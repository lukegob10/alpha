import { AlphaIgnoreController } from "../ignore/AlphaIgnoreController"
import { resolveImageMentions, textHasImageMention } from "./resolveImageMentions"

type ImageLimits = { maxImageFileSize?: number; maxTotalImageSize?: number }

interface UserMessageImages {
	text?: string
	images?: string[]
	task?: { cwd: string; alphaIgnoreController?: AlphaIgnoreController }
	draftCwd?: string
	signal?: AbortSignal
}

/** Prepare local images under the receiving workspace's policy before admitting the user's message. */
export async function prepareUserMessageImages(
	{ text = "", images, task, draftCwd, signal }: UserMessageImages,
	readLimits: () => Promise<ImageLimits>,
) {
	const hasLocalImages = textHasImageMention(text)
	if (!hasLocalImages && !images?.length) return { text, images: [] }
	signal?.throwIfAborted()
	const { maxImageFileSize, maxTotalImageSize } = await readLimits()
	signal?.throwIfAborted()
	const temporaryPolicy = hasLocalImages && draftCwd ? new AlphaIgnoreController(draftCwd) : undefined
	try {
		const policy = task?.alphaIgnoreController ?? temporaryPolicy
		if (temporaryPolicy) await temporaryPolicy.initialize()
		else if (hasLocalImages && policy) await policy.waitForPolicy()
		return await resolveImageMentions({
			text,
			images,
			cwd: policy ? (task?.cwd ?? draftCwd) : undefined,
			alphaIgnoreController: policy,
			signal,
			maxImageFileSize,
			maxTotalImageSize,
		})
	} finally {
		temporaryPolicy?.dispose()
	}
}
