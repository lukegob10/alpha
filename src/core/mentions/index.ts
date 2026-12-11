import fs from "fs/promises"
import * as path from "path"

import * as vscode from "vscode"
import { isBinaryFile } from "isbinaryfile"
import { t } from "../../i18n"

import {
	mentionRegexGlobal,
	commandRegexGlobal,
	unescapeSpaces,
	getTicketMentionLocator,
	extractExplicitSkillMentions,
} from "../../shared/context-mentions"

import { getCommitInfo, getWorkingState } from "../../utils/git"

import { openFile } from "../../integrations/misc/open-file"
import { extractTextFromFileWithMetadata, type ExtractTextResult } from "../../integrations/misc/extract-text"
import { diagnosticsToProblemsString } from "../../integrations/diagnostics"
import { DEFAULT_LINE_LIMIT } from "../prompts/tools/native-tools/read_file"

import { FileContextTracker } from "../context-tracking/FileContextTracker"

import { AlphaIgnoreController } from "../ignore/AlphaIgnoreController"
import { buildSkillResult, resolveSkillContentForMode, type SkillLookup } from "../../services/skills/skillInvocation"
import { SkillSelectionError } from "../../services/skills/SkillSelectionError"
import { digestValue } from "../agent/StepContext"
import type { SkillContent } from "../../shared/skills"
import { parsePlanModeCommand } from "../../shared/plan-mode"
import { planModeSlug } from "../../shared/modes"
import type { TicketActivity } from "@alpha-code/types"
import { TicketStore } from "../../services/tickets/TicketStore"
import { readTicketMentions } from "../../services/tickets/TicketChat"

export async function openMention(cwd: string, mention?: string): Promise<void> {
	if (!mention) {
		return
	}

	const ticketLocator = getTicketMentionLocator(mention)
	if (!cwd && (ticketLocator || mention.startsWith("/"))) {
		void vscode.window.showErrorMessage(t("common:errors.no_workspace"))
		return
	}
	if (ticketLocator) {
		const store = await TicketStore.forWorkspace(cwd)
		const ticket = await store.read(ticketLocator)
		await vscode.commands.executeCommand("alpha.openTickets", { project: store.projectId, id: ticket.id })
	} else if (mention.startsWith("/")) {
		// Slice off the leading slash and unescape any spaces in the path
		const relPath = unescapeSpaces(mention.slice(1))
		const absPath = path.resolve(cwd, relPath)
		if (mention.endsWith("/")) {
			await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(absPath))
		} else {
			await openFile(absPath, { literalPath: true })
		}
	} else if (mention === "problems") {
		vscode.commands.executeCommand("workbench.actions.view.problems")
	} else if (mention === "terminal") {
		vscode.commands.executeCommand("workbench.action.terminal.focus")
	} else if (mention.startsWith("http")) {
		vscode.env.openExternal(vscode.Uri.parse(mention))
	}
}

/**
 * Represents a content block generated from an @ mention.
 * These are returned separately from the user's text to enable
 * proper formatting as distinct message blocks.
 */
export interface MentionContentBlock {
	type: "file" | "folder" | "url" | "diagnostics" | "git_changes" | "git_commit" | "terminal" | "skill" | "ticket"
	/** Path for file/folder mentions */
	path?: string
	/** The content to display */
	content: string
	/** Metadata about truncation (for files) */
	metadata?: {
		totalLines: number
		returnedLines: number
		wasTruncated: boolean
		linesShown?: [number, number]
		firstClippedLine?: number
	}
}

export interface LoadedMentionSkill {
	name: string
	path: string
	digest: string
}

export interface ParseMentionsResult {
	/** User's text with @ mentions replaced by clean path references */
	text: string
	/** Separate content blocks for each mention (file content, URLs, etc.) */
	contentBlocks: MentionContentBlock[]
	slashCommandHelp?: string
	mode?: string // Host-owned /plan admission
	loadedSkills?: readonly LoadedMentionSkill[]
}

/**
 * Formats file content to look like a read_file tool result.
 * Reports omitted source content and recovery through the currently available tool surface.
 */
function formatFileReadResult(filePath: string, result: ExtractTextResult): string {
	const header = `[read_file for '${filePath}']`

	if (result.wasTruncated && result.linesShown) {
		const [start, end] = result.linesShown
		// A shortened line is not a complete read: advancing past it loses its tail.
		const nextOffset = result.firstClippedLine ?? end + 1
		const clippedLineNotice =
			result.firstClippedLine === undefined
				? ""
				: `One or more shown lines were shortened; the first shortened line is ${result.firstClippedLine}.\n`
		const recovery = result.isExtractedDocument
			? `${clippedLineNotice}Line numbers refer to extracted document text, not the original file bytes.
If read_file is offered for this task, reread the document with offset=${nextOffset} and limit=${DEFAULT_LINE_LIMIT}; copy any returned Continuation exactly to recover remaining content, including partial-line tails.
Otherwise, recover the missing text with an available approved document-extraction tool. Shell line offsets into the original file do not identify these extracted-text positions.`
			: result.firstClippedLine !== undefined
				? `One or more shown lines were shortened; the first shortened line is ${result.firstClippedLine}.
To recover omitted content: Use the available exec_command tool to reread from line ${nextOffset} in bounded character chunks. Do not advance past a shortened line until its omitted tail is covered.`
				: `To read more: Use the available exec_command tool to read bounded line ranges starting at line ${nextOffset}.`
		const fileReadRecovery = result.isExtractedDocument
			? ""
			: `
If read_file is already offered for this task, reread with offset=${nextOffset} and limit=${DEFAULT_LINE_LIMIT}; copy any returned Continuation exactly to recover remaining content, including partial-line tails.`
		return `${header}
IMPORTANT: File content truncated.
Status: Showing lines ${start}-${end} of ${result.totalLines} total lines.
${recovery}${fileReadRecovery}

File: ${filePath}
${result.content}`
	}

	return `${header}
File: ${filePath}
${result.content}`
}

function isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
	const relativePath = path.relative(rootPath, candidatePath)
	return (
		relativePath === "" ||
		(relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath))
	)
}

async function resolveWorkspaceMentionPath(cwd: string, candidatePath: string): Promise<string> {
	const workspacePath = path.resolve(cwd)
	const resolvedCandidate = path.resolve(candidatePath)

	if (!isPathWithinRoot(workspacePath, resolvedCandidate)) {
		throw new Error("Mention path is outside the current workspace.")
	}

	const [realWorkspacePath, realCandidatePath] = await Promise.all([
		fs.realpath(workspacePath),
		fs.realpath(resolvedCandidate),
	])

	if (!isPathWithinRoot(realWorkspacePath, realCandidatePath)) {
		throw new Error("Mention path is outside the current workspace.")
	}

	return realCandidatePath
}

export async function parseMentions(
	text: string,
	cwd: string,
	fileContextTracker?: FileContextTracker,
	alphaIgnoreController?: AlphaIgnoreController,
	showAlphaIgnoredFiles: boolean = false,
	// Preserve positional callers; automatic inclusion does not gate explicit mentions.
	_includeDiagnosticMessages: boolean = true,
	maxDiagnosticMessages: number = 50,
	skillsManager?: SkillLookup,
	currentMode: string = "code",
	onTicketActivity?: (activity: TicketActivity) => Promise<void>,
	signal?: AbortSignal,
): Promise<ParseMentionsResult> {
	signal?.throwIfAborted()
	const mentions: Set<string> = new Set()
	const validSkills: Map<string, SkillContent> = new Map()
	const contentBlocks: MentionContentBlock[] = []
	const explicitSkillHelp: string[] = []
	const planCommand = parsePlanModeCommand(text)
	let parsedText = planCommand?.rewrittenText ?? text
	const commandMode = planCommand ? planModeSlug : undefined

	// /plan owns its entire prompt remainder; only other slash requests load skills.
	const commandMatches = planCommand ? [] : Array.from(parsedText.matchAll(commandRegexGlobal))
	const uniqueSkillNames = new Set(commandMatches.map(([, name]) => name))
	const slashSkills = await Promise.all(
		Array.from(uniqueSkillNames).map(async (name) => {
			try {
				const content = await resolveSkillContentForMode(skillsManager, name, currentMode)
				signal?.throwIfAborted()
				return [name, content] as const
			} catch {
				signal?.throwIfAborted()
				return [name, null] as const
			}
		}),
	)
	for (const [name, content] of slashSkills) {
		if (content) validSkills.set(name, content)
	}

	// Resolve explicit skill requests in the host before the model sees the turn.
	// The supplied lookup already carries human-input provenance and any frozen child scope.
	const explicitSelectors = new Set<string>()
	for (const { selector, name } of extractExplicitSkillMentions(parsedText)) {
		if (explicitSelectors.has(selector) || !skillsManager) continue
		explicitSelectors.add(selector)
		signal?.throwIfAborted()
		try {
			const skillContent = skillsManager.getExplicitSkillContent
				? await skillsManager.getExplicitSkillContent(selector, commandMode ?? currentMode)
				: await skillsManager.getSkillContent(selector, commandMode ?? currentMode)
			signal?.throwIfAborted()
			if (skillContent) {
				validSkills.set(skillContent.path, skillContent)
			} else if (selector !== name || selector.includes(":")) {
				explicitSkillHelp.push(
					`Skill '${name}' could not be loaded for this task. Check its selected path, enabled state, mode, and task scope.`,
				)
			}
		} catch (error) {
			signal?.throwIfAborted()
			explicitSkillHelp.push(
				error instanceof SkillSelectionError
					? error.message
					: `Skill '${name}' could not be loaded. Check that the selection is unambiguous and its SKILL.md is readable.`,
			)
		}
	}

	// Expand only skills found in the effective catalog; unknown slash text stays literal.
	for (const [match, commandName] of commandMatches) {
		if (validSkills.has(commandName)) {
			parsedText = parsedText.replace(match, `Skill '${commandName}' (see below for skill instructions)`)
		}
	}

	// Second pass: handle regular mentions - replace with clean references
	// Content will be provided as separate blocks that look like read_file results
	parsedText = parsedText.replace(mentionRegexGlobal, (match, mention) => {
		const ticketLocator = getTicketMentionLocator(mention)
		mentions.add(ticketLocator ? `ticket:${ticketLocator}` : mention)
		if (ticketLocator) {
			return `Alpha ticket ${ticketLocator} (attached below)`
		} else if (mention.startsWith("http")) {
			return `'${mention}'`
		} else if (mention.startsWith("/")) {
			// Clean path reference - no "see below" since we format like tool results
			const mentionPath = mention.slice(1)
			return mentionPath.endsWith("/") ? `'${mentionPath}'` : `'${mentionPath}'`
		} else if (mention === "problems") {
			return `Workspace Problems (see below for diagnostics)`
		} else if (mention === "git-changes") {
			return `Working directory changes (see below for details)`
		} else if (/^[a-f0-9]{7,40}$/.test(mention)) {
			return `Git commit '${mention}' (see below for commit info)`
		} else if (mention === "terminal") {
			return `Terminal Output (see below for output)`
		}
		return match
	})

	const ticketLocators = Array.from(mentions)
		.map(getTicketMentionLocator)
		.filter((locator): locator is string => !!locator)
	let ticketResults: Awaited<ReturnType<typeof readTicketMentions>> | undefined
	let ticketIndex = 0
	for (const mention of mentions) {
		signal?.throwIfAborted()
		const ticketLocator = getTicketMentionLocator(mention)
		if (ticketLocator) {
			ticketResults ??= await readTicketMentions(cwd, ticketLocators, signal)
			signal?.throwIfAborted()
			const result = ticketResults[ticketIndex++]
			contentBlocks.push({ type: "ticket", content: result.content })
			await onTicketActivity?.(result.activity)
		} else if (mention.startsWith("/")) {
			const mentionPath = mention.slice(1)
			try {
				const fileResult = await getFileOrFolderContentWithMetadata(
					mentionPath,
					cwd,
					alphaIgnoreController,
					showAlphaIgnoredFiles,
					fileContextTracker,
					signal,
				)
				contentBlocks.push(fileResult)
			} catch (error) {
				const errorMsg = error instanceof Error ? error.message : String(error)
				contentBlocks.push({
					type: mention.endsWith("/") ? "folder" : "file",
					path: mentionPath,
					content: `[read_file for '${mentionPath}']\nError: ${errorMsg}`,
				})
			}
		} else if (mention === "problems") {
			try {
				// An explicit request is independent of automatic post-write diagnostic inclusion.
				const problems = await getWorkspaceProblems(cwd, maxDiagnosticMessages)
				parsedText += `\n\n<workspace_diagnostics>\n${problems}\n</workspace_diagnostics>`
			} catch (error) {
				parsedText += `\n\n<workspace_diagnostics>\nError fetching diagnostics: ${error.message}\n</workspace_diagnostics>`
			}
		} else if (mention === "git-changes") {
			try {
				const workingState = await getWorkingState(cwd, signal)
				parsedText += `\n\n<git_working_state>\n${workingState}\n</git_working_state>`
			} catch (error) {
				signal?.throwIfAborted()
				parsedText += `\n\n<git_working_state>\nError fetching working state: ${error.message}\n</git_working_state>`
			}
		} else if (/^[a-f0-9]{7,40}$/.test(mention)) {
			try {
				const commitInfo = await getCommitInfo(mention, cwd, signal)
				parsedText += `\n\n<git_commit hash="${mention}">\n${commitInfo}\n</git_commit>`
			} catch (error) {
				signal?.throwIfAborted()
				parsedText += `\n\n<git_commit hash="${mention}">\nError fetching commit info: ${error.message}\n</git_commit>`
			}
		} else if (mention === "terminal") {
			try {
				const terminalOutput = await getLatestTerminalOutput(signal)
				parsedText += `\n\n<terminal_output>\n${terminalOutput}\n</terminal_output>`
			} catch (error) {
				signal?.throwIfAborted()
				parsedText += `\n\n<terminal_output>\nError fetching terminal output: ${error.message}\n</terminal_output>`
			}
		}
	}

	let slashCommandHelp = ""
	const includedSkillPaths = new Set<string>()
	const loadedSkills: LoadedMentionSkill[] = []
	for (const skillContent of validSkills.values()) {
		if (includedSkillPaths.has(skillContent.path)) continue
		includedSkillPaths.add(skillContent.path)
		loadedSkills.push({
			name: skillContent.name,
			path: skillContent.path,
			digest: digestValue(skillContent.instructions),
		})
		slashCommandHelp += `\n\n${buildSkillResult(skillContent.name, undefined, skillContent)}`
	}
	if (explicitSkillHelp.length) slashCommandHelp += `\n\n${explicitSkillHelp.join("\n")}`

	signal?.throwIfAborted()
	return {
		text: parsedText,
		contentBlocks,
		mode: commandMode,
		...(loadedSkills.length ? { loadedSkills } : {}),
		slashCommandHelp: slashCommandHelp.trim() || undefined,
	}
}

/**
 * Gets file or folder content and returns it as a MentionContentBlock
 * formatted to look like a read_file tool result.
 */
async function getFileOrFolderContentWithMetadata(
	mentionPath: string,
	cwd: string,
	alphaIgnoreController?: any,
	showAlphaIgnoredFiles: boolean = false,
	fileContextTracker?: FileContextTracker,
	signal?: AbortSignal,
): Promise<MentionContentBlock> {
	signal?.throwIfAborted()
	const unescapedPath = unescapeSpaces(mentionPath)
	const isFolder = mentionPath.endsWith("/")

	try {
		const absPath = await resolveWorkspaceMentionPath(cwd, path.resolve(cwd, unescapedPath))
		const stats = await fs.stat(absPath)

		if (stats.isFile()) {
			// Avoid trying to include image binary content as text context.
			// Image mentions are handled separately via image attachment flow.
			const isBinary = await isBinaryFile(absPath).catch(() => false)
			if (isBinary) {
				return {
					type: "file",
					path: mentionPath,
					content: `[read_file for '${mentionPath}']\nNote: Binary file omitted from context.`,
				}
			}
			if (alphaIgnoreController && !alphaIgnoreController.validateAccess(unescapedPath)) {
				return {
					type: "file",
					path: mentionPath,
					content: `[read_file for '${mentionPath}']\nNote: File is ignored by .alphaignore.`,
				}
			}
			try {
				const result = signal
					? await extractTextFromFileWithMetadata(absPath, DEFAULT_LINE_LIMIT, signal)
					: await extractTextFromFileWithMetadata(absPath)
				signal?.throwIfAborted()

				// Track file context
				if (fileContextTracker) {
					await fileContextTracker.trackFileContext(mentionPath, "file_mentioned")
				}
				signal?.throwIfAborted()

				return {
					type: "file",
					path: mentionPath,
					content: formatFileReadResult(mentionPath, result),
					metadata: {
						totalLines: result.totalLines,
						returnedLines: result.returnedLines,
						wasTruncated: result.wasTruncated,
						linesShown: result.linesShown,
						...(result.firstClippedLine === undefined ? {} : { firstClippedLine: result.firstClippedLine }),
					},
				}
			} catch (error) {
				const errorMsg = error instanceof Error ? error.message : String(error)
				return {
					type: "file",
					path: mentionPath,
					content: `[read_file for '${mentionPath}']\nError: ${errorMsg}`,
				}
			}
		} else if (stats.isDirectory()) {
			const entries = await fs.readdir(absPath, { withFileTypes: true })
			let folderListing = ""
			const fileReadResults: string[] = []
			const LOCK_SYMBOL = "🔒"

			for (let index = 0; index < entries.length; index++) {
				signal?.throwIfAborted()
				const entry = entries[index]
				const isLast = index === entries.length - 1
				const linePrefix = isLast ? "└── " : "├── "
				const entryPath = path.join(absPath, entry.name)

				let isIgnored = false
				if (alphaIgnoreController) {
					isIgnored = !alphaIgnoreController.validateAccess(entryPath)
				}

				if (isIgnored && !showAlphaIgnoredFiles) {
					continue
				}

				const displayName = isIgnored ? `${LOCK_SYMBOL} ${entry.name}` : entry.name

				if (entry.isFile()) {
					folderListing += `${linePrefix}${displayName}\n`
					if (!isIgnored) {
						const filePath = path.join(mentionPath, entry.name)
						try {
							const absoluteFilePath = await resolveWorkspaceMentionPath(
								cwd,
								path.resolve(absPath, entry.name),
							)
							const isBinary = await isBinaryFile(absoluteFilePath).catch(() => false)
							if (!isBinary) {
								const result = signal
									? await extractTextFromFileWithMetadata(
											absoluteFilePath,
											DEFAULT_LINE_LIMIT,
											signal,
										)
									: await extractTextFromFileWithMetadata(absoluteFilePath)
								signal?.throwIfAborted()
								fileReadResults.push(formatFileReadResult(filePath.toPosix(), result))
							}
						} catch (error) {
							// Skip files that can't be read
						}
					}
				} else if (entry.isDirectory()) {
					folderListing += `${linePrefix}${displayName}/\n`
				} else {
					folderListing += `${linePrefix}${displayName}\n`
				}
			}

			// Format folder content similar to read_file output
			let content = `[read_file for folder '${mentionPath}']\nFolder listing:\n${folderListing}`
			if (fileReadResults.length > 0) {
				content += `\n\n--- File Contents ---\n\n${fileReadResults.join("\n\n")}`
			}

			return {
				type: "folder",
				path: mentionPath,
				content,
			}
		} else {
			return {
				type: isFolder ? "folder" : "file",
				path: mentionPath,
				content: `[read_file for '${mentionPath}']\nError: Unable to read (not a file or directory)`,
			}
		}
	} catch (error) {
		const errorMsg = error instanceof Error ? error.message : String(error)
		throw new Error(`Failed to access path "${mentionPath}": ${errorMsg}`)
	}
}

async function getWorkspaceProblems(cwd: string, maxDiagnosticMessages: number = 50): Promise<string> {
	const diagnostics = vscode.languages.getDiagnostics()
	const result = await diagnosticsToProblemsString(
		diagnostics,
		[vscode.DiagnosticSeverity.Error, vscode.DiagnosticSeverity.Warning],
		cwd,
		true,
		maxDiagnosticMessages,
	)
	if (!result) {
		return "No errors or warnings detected."
	}
	return result
}

/**
 * Gets the contents of the active terminal
 * @returns The terminal contents as a string
 */
export async function getLatestTerminalOutput(signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted()
	const terminal = vscode.window.activeTerminal
	if (!terminal) return ""

	const clipboard = vscode.env.clipboard
	const originalClipboard = await clipboard.readText()
	signal?.throwIfAborted()
	if (vscode.window.activeTerminal !== terminal) return ""
	let copiedClipboard: string | undefined

	await vscode.commands.executeCommand("workbench.action.terminal.selectAll")
	try {
		signal?.throwIfAborted()
		if (vscode.window.activeTerminal !== terminal) return ""
		await vscode.commands.executeCommand("workbench.action.terminal.copySelection")
		signal?.throwIfAborted()
		const contents = await clipboard.readText()
		signal?.throwIfAborted()
		copiedClipboard = contents
	} finally {
		try {
			if (vscode.window.activeTerminal === terminal) {
				await vscode.commands.executeCommand("workbench.action.terminal.clearSelection")
			}
		} finally {
			// Copy only warrants restoration while the clipboard still holds what we captured.
			if (
				copiedClipboard !== undefined &&
				copiedClipboard !== originalClipboard &&
				(await clipboard.readText()) === copiedClipboard
			) {
				await clipboard.writeText(originalClipboard)
			}
		}
	}

	signal?.throwIfAborted()
	if (copiedClipboard === originalClipboard) return ""
	let terminalContents = copiedClipboard.trim()
	// Clean up command separation
	const lines = terminalContents.split("\n")
	const lastLine = lines.pop()?.trim()

	if (lastLine) {
		let i = lines.length - 1

		while (i >= 0 && !lines[i].trim().startsWith(lastLine)) {
			i--
		}

		terminalContents = lines.slice(Math.max(i, 0)).join("\n")
	}

	return terminalContents
}

// Export processUserContentMentions from its own file
export { processUserContentMentions } from "./processUserContentMentions"
export type { ProcessUserContentMentionsResult } from "./processUserContentMentions"
