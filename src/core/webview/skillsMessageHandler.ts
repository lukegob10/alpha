import * as vscode from "vscode"

import type { SkillMetadata, WebviewMessage } from "@alpha-code/types"

import type { AlphaProvider } from "./AlphaProvider"
import { openFile } from "../../integrations/misc/open-file"
import { t } from "../../i18n"
import { builtinSkillInspectionUri } from "../../services/skills/builtinSkillInspection"
import type { SkillsManager } from "../../services/skills/SkillsManager"

type SkillSource = SkillMetadata["source"]

async function publishSkillCatalog(
	provider: AlphaProvider,
	manager: SkillsManager,
	skills = manager.getSkillsMetadata(),
): Promise<SkillMetadata[]> {
	if (manager.isCatalogUnavailable) {
		await provider.postMessageToWebview({ type: "skills", skillsError: "unavailable" })
		return []
	}
	await provider.postMessageToWebview({ type: "skills", skills })
	return skills
}

/**
 * Handles the requestSkills message - returns all skills metadata
 */
export async function handleRequestSkills(provider: AlphaProvider): Promise<SkillMetadata[]> {
	try {
		const skillsManager = provider.getSkillsManager()
		if (skillsManager) {
			const skills = await skillsManager.refreshSkills()
			return await publishSkillCatalog(provider, skillsManager, skills)
		} else {
			await provider.postMessageToWebview({ type: "skills", skillsError: "unavailable" })
			return []
		}
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		provider.log(`Error fetching skills: ${errorMessage}`)
		// A failed refresh is not an empty catalog; keep the webview's last successful list available.
		await provider.postMessageToWebview({ type: "skills", skillsError: "unavailable" })
		return []
	}
}

/**
 * Handles the createSkill message - creates a new skill
 */
export async function handleCreateSkill(
	provider: AlphaProvider,
	message: WebviewMessage,
): Promise<SkillMetadata[] | undefined> {
	try {
		const skillName = message.skillName
		const source = message.source as SkillSource
		const skillDescription = message.skillDescription
		// Fall back to the legacy selector only when the mode list was omitted.
		let modeSlugs = message.skillModeSlugs
		if (modeSlugs === undefined && message.skillMode) modeSlugs = [message.skillMode]

		if (!skillName || !source || !skillDescription) {
			throw new Error(t("skills:errors.missing_create_fields"))
		}

		if (source !== "global" && source !== "project") {
			throw new Error(t("skills:errors.builtin_read_only"))
		}

		const skillsManager = provider.getSkillsManager()
		if (!skillsManager) {
			throw new Error(t("skills:errors.manager_unavailable"))
		}

		const createdPath = await skillsManager.createSkill(skillName, source, skillDescription, modeSlugs)

		// Open the created file in the editor
		openFile(createdPath)

		// Send updated skills list
		return await publishSkillCatalog(provider, skillsManager)
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		provider.log(`Error creating skill: ${errorMessage}`)
		vscode.window.showErrorMessage(`Failed to create skill: ${errorMessage}`)
		return undefined
	}
}

/**
 * Handles the deleteSkill message - deletes a skill
 */
export async function handleDeleteSkill(
	provider: AlphaProvider,
	message: WebviewMessage,
): Promise<SkillMetadata[] | undefined> {
	try {
		const skillName = message.skillName
		const source = message.source as SkillSource
		// Support new skillModeSlugs array or fall back to legacy skillMode
		const skillMode = message.skillModeSlugs?.[0] ?? message.skillMode

		if (!skillName || !source) {
			throw new Error(t("skills:errors.missing_delete_fields"))
		}

		if (source !== "global" && source !== "project") {
			throw new Error(t("skills:errors.builtin_read_only"))
		}

		const skillsManager = provider.getSkillsManager()
		if (!skillsManager) {
			throw new Error(t("skills:errors.manager_unavailable"))
		}

		await skillsManager.deleteSkill(skillName, source, skillMode, {
			path: message.skillPath,
			modeSlugs: message.skillModeSlugs,
		})

		// Send updated skills list
		return await publishSkillCatalog(provider, skillsManager)
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		provider.log(`Error deleting skill: ${errorMessage}`)
		vscode.window.showErrorMessage(`Failed to delete skill: ${errorMessage}`)
		return undefined
	}
}

/**
 * Handles the moveSkill message - moves a skill to a different mode
 */
export async function handleMoveSkill(
	provider: AlphaProvider,
	message: WebviewMessage,
): Promise<SkillMetadata[] | undefined> {
	try {
		const skillName = message.skillName
		const source = message.source as SkillSource
		const currentMode = message.skillMode
		const newMode = message.newSkillMode

		if (!skillName || !source) {
			throw new Error(t("skills:errors.missing_move_fields"))
		}

		if (source !== "global" && source !== "project") {
			throw new Error(t("skills:errors.builtin_read_only"))
		}

		const skillsManager = provider.getSkillsManager()
		if (!skillsManager) {
			throw new Error(t("skills:errors.manager_unavailable"))
		}

		await skillsManager.moveSkill(skillName, source, currentMode, newMode)

		// Send updated skills list
		return await publishSkillCatalog(provider, skillsManager)
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		provider.log(`Error moving skill: ${errorMessage}`)
		vscode.window.showErrorMessage(`Failed to move skill: ${errorMessage}`)
		return undefined
	}
}

/**
 * Handles the updateSkillModes message - updates the mode associations for a skill
 */
export async function handleUpdateSkillModes(
	provider: AlphaProvider,
	message: WebviewMessage,
): Promise<SkillMetadata[] | undefined> {
	try {
		const skillName = message.skillName
		const source = message.source as SkillSource
		const newModeSlugs = message.newSkillModeSlugs

		if (!skillName || !source) {
			throw new Error(t("skills:errors.missing_update_modes_fields"))
		}

		if (source !== "global" && source !== "project") {
			throw new Error(t("skills:errors.builtin_read_only"))
		}

		const skillsManager = provider.getSkillsManager()
		if (!skillsManager) {
			throw new Error(t("skills:errors.manager_unavailable"))
		}

		await skillsManager.updateSkillModes(skillName, source, newModeSlugs, {
			path: message.skillPath,
			modeSlugs: message.skillModeSlugs,
			mode: message.skillMode,
		})

		// Send updated skills list
		return await publishSkillCatalog(provider, skillsManager)
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		provider.log(`Error updating skill modes: ${errorMessage}`)
		vscode.window.showErrorMessage(`Failed to update skill modes: ${errorMessage}`)
		return undefined
	}
}

/**
 * Handles the openSkillFile message - opens a skill file in the editor
 */
export async function handleOpenSkillFile(provider: AlphaProvider, message: WebviewMessage): Promise<void> {
	try {
		const skillName = message.skillName
		const source = message.source as SkillSource

		if (!skillName || !source) {
			throw new Error(t("skills:errors.missing_delete_fields"))
		}

		const skillsManager = provider.getSkillsManager()
		if (!skillsManager) {
			throw new Error(t("skills:errors.manager_unavailable"))
		}

		const skill = skillsManager.findSkillByNameAndSource(skillName, source, {
			path: message.skillPath,
			modeSlugs: message.skillModeSlugs,
			mode: message.skillMode,
		})
		if (!skill) {
			throw new Error(t("skills:errors.skill_not_found", { name: skillName }))
		}

		if (source === "builtin") {
			const document = await vscode.workspace.openTextDocument(builtinSkillInspectionUri(skill.name))
			await vscode.window.showTextDocument(document, { preview: true })
		} else {
			await skillsManager.assertSkillEditable(skill)
			openFile(skill.path)
		}
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		provider.log(`Error opening skill file: ${errorMessage}`)
		vscode.window.showErrorMessage(`Failed to open skill file: ${errorMessage}`)
	}
}
