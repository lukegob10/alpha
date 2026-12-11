import { describe, expect, it, vi } from "vitest"
import {
	agentLifecycleEventMessageSchema,
	agentLifecycleEventSchema,
	agentLifecycleSnapshotMessageSchema,
	agentLifecycleSnapshotSchema,
	type AgentLifecycleEvent,
	type AgentLifecycleSnapshot,
	TaskLifecycleState,
	TaskStatus,
} from "@alpha-code/types"

import type { AgentLifecycleAppendReceipt } from "../../agent/lifecycle/AgentLifecycleJournal"
import { reduceAgentLifecycleEvent } from "../../agent/lifecycle/reducer"
import {
	AgentLifecycleProjector,
	projectAgentLifecycleSnapshot,
	projectAlphaMessageStatus,
} from "../AgentLifecycleProjection"

const ids = { taskId: "task-projection", runId: "run-1", turnId: "turn-1" }

function phaseEvent(
	eventId: string,
	sequence: number,
	phase: "planning" | "working" | "waiting" = "working",
	taskId = ids.taskId,
): AgentLifecycleEvent {
	return agentLifecycleEventSchema.parse({
		version: 1,
		eventId,
		sequence,
		taskId,
		runId: ids.runId,
		turnId: ids.turnId,
		occurredAt: sequence,
		type: "phase_changed",
		payload: { phase },
	})
}

function emptySnapshot(overrides: Partial<AgentLifecycleSnapshot> = {}): AgentLifecycleSnapshot {
	return agentLifecycleSnapshotSchema.parse({
		version: 1,
		...ids,
		status: "in_progress",
		phase: "working",
		lastSequence: 0,
		items: [],
		steps: [],
		acceptedToolCallIds: [],
		terminalToolCallIds: [],
		processedEvents: [],
		...overrides,
	})
}

function journalReceipts(...events: AgentLifecycleEvent[]): AgentLifecycleAppendReceipt[] {
	let snapshot = emptySnapshot()
	return events.map((event) => {
		snapshot = reduceAgentLifecycleEvent(snapshot, event)
		return { event, snapshot, sequence: event.sequence, replayed: false, snapshotWritten: false }
	})
}

describe("AgentLifecycleProjector", () => {
	it("projects growing journal receipts with one reduction after restoration", () => {
		const [restored, next, last] = journalReceipts(
			phaseEvent("event-1", 1),
			phaseEvent("event-2", 2, "planning"),
			phaseEvent("event-3", 3, "waiting"),
		)
		const published: number[] = []
		const projector = new AgentLifecycleProjector({
			onSnapshotUpdated: (snapshot) => void published.push(snapshot.lastSequence),
		})
		projector.ingestSnapshot(restored.snapshot)
		const parse = vi.spyOn(agentLifecycleSnapshotSchema, "parse")
		try {
			expect(projector.ingestJournalReceipt(next)).toMatchObject({
				kind: "applied",
				event: next.event,
				previousSnapshot: restored.snapshot,
				snapshot: next.snapshot,
			})
			expect(parse).toHaveBeenCalledTimes(2)
			parse.mockClear()

			const projection = projector.ingestJournalReceipt(last)
			expect(projection).toMatchObject({
				kind: "applied",
				event: last.event,
				previousSnapshot: next.snapshot,
				snapshot: last.snapshot,
			})
			expect(parse).not.toHaveBeenCalled()
			expect(published).toEqual([1, 2, 3])

			last.snapshot.processedEvents.length = 0
			projection.snapshot!.processedEvents.length = 0
			expect(projector.getSnapshot(ids.taskId)?.processedEvents).toHaveLength(3)
		} finally {
			parse.mockRestore()
		}
	})

	it("uses normal reduction when a journal continuation has a different prior receipt", () => {
		const first = journalReceipts(phaseEvent("event-1", 1))[0]
		const [, continuation] = journalReceipts(phaseEvent("other-event-1", 1), phaseEvent("event-2", 2, "planning"))
		const projector = new AgentLifecycleProjector()
		projector.ingestJournalReceipt(first)

		const projection = projector.ingestJournalReceipt(continuation)

		expect(projection.kind).toBe("applied")
		expect(projection.snapshot?.processedEvents.map(({ eventId }) => eventId)).toEqual(["event-1", "event-2"])
	})

	it("keeps compatibility history until an authoritative resync and clears journal alignment with the task", () => {
		const [first, next, last] = journalReceipts(
			phaseEvent("event-1", 1),
			phaseEvent("event-2", 2, "planning"),
			phaseEvent("event-3", 3, "waiting"),
		)
		const projector = new AgentLifecycleProjector()
		expect(projector.ingestJournalReceipt(first).kind).toBe("applied")

		const [compatibility] = journalReceipts(phaseEvent("compatibility", 1))
		projector.ingestSnapshot(compatibility.snapshot)
		expect(projector.ingestJournalReceipt(next).snapshot?.processedEvents[0].eventId).toBe("compatibility")
		expect(projector.ingestEvent(phaseEvent("event-4", 4)).kind).toBe("resync_required")
		expect(projector.ingestJournalReceipt(last).kind).toBe("resync_required")
		expect(projector.getSnapshot(ids.taskId)?.lastSequence).toBe(2)

		expect(projector.ingestJournalReceipt({ ...last, replayed: true }).kind).toBe("snapshot_applied")
		expect(projector.needsSnapshotResync(ids.taskId)).toBe(false)
		expect(projector.ingestJournalReceipt({ ...next, replayed: true }).kind).toBe("ignored")
		expect(projector.getSnapshot(ids.taskId)).toEqual(last.snapshot)

		projector.clear(ids.taskId)
		expect(projector.ingestJournalReceipt(next)).toMatchObject({
			kind: "resync_required",
			request: { reason: "sequence_gap" },
		})
	})

	it("validates lifecycle envelopes and rejects conflicting aliases", () => {
		const event = phaseEvent("event-1", 1)
		const snapshot = emptySnapshot()

		expect(
			agentLifecycleEventMessageSchema.safeParse({ type: "agentLifecycleEvent", payload: event }).success,
		).toBe(true)
		expect(
			agentLifecycleEventMessageSchema.safeParse({
				type: "agentLifecycleEvent",
				payload: event,
				event: { ...event, eventId: "different-event" },
			}).success,
		).toBe(false)
		expect(
			agentLifecycleSnapshotMessageSchema.safeParse({
				type: "agentLifecycleSnapshot",
				taskId: ids.taskId,
				payload: snapshot,
			}).success,
		).toBe(true)
		expect(
			agentLifecycleSnapshotMessageSchema.safeParse({
				type: "agentLifecycleSnapshot",
				taskId: "other-task",
				payload: snapshot,
			}).success,
		).toBe(false)
	})

	it("freezes deltas after a sequence gap until a trusted snapshot resync", () => {
		const requests: Array<{ taskId: string; reason: string }> = []
		const projector = new AgentLifecycleProjector({
			onSnapshotResyncRequired: (request) => {
				requests.push({ taskId: request.taskId, reason: request.reason })
			},
		})

		expect(projector.ingestEvent(phaseEvent("event-1", 1)).kind).toBe("applied")
		const gap = projector.ingestEvent(phaseEvent("event-3", 3, "waiting"))
		expect(gap.kind).toBe("resync_required")
		expect(gap.request).toMatchObject({
			taskId: ids.taskId,
			expectedSequence: 2,
			receivedSequence: 3,
			reason: "sequence_gap",
		})
		expect(projector.needsSnapshotResync(ids.taskId)).toBe(true)
		expect(requests).toEqual([{ taskId: ids.taskId, reason: "sequence_gap" }])

		// A late delta cannot silently fill the gap or move the trusted state.
		const blocked = projector.ingestEvent(phaseEvent("event-2", 2, "planning"))
		expect(blocked.kind).toBe("resync_required")
		expect(blocked.request).toBe(gap.request)
		expect(requests).toHaveLength(1)
		expect(projector.getSnapshot(ids.taskId)?.lastSequence).toBe(1)

		const source = new AgentLifecycleProjector()
		source.ingestEvent(phaseEvent("event-1", 1))
		source.ingestEvent(phaseEvent("event-2", 2, "planning"))
		const resynced = projector.ingestSnapshot(source.getSnapshot(ids.taskId))
		expect(resynced.kind).toBe("snapshot_applied")
		expect(projector.needsSnapshotResync(ids.taskId)).toBe(false)
		expect(projector.ingestEvent(phaseEvent("event-3", 3, "waiting")).kind).toBe("applied")
		expect(projector.getSnapshot(ids.taskId)).toMatchObject({ phase: "waiting", lastSequence: 3 })
	})

	it("ignores a delayed same-turn snapshot without publishing an older projection", () => {
		const published: AgentLifecycleSnapshot[] = []
		const projector = new AgentLifecycleProjector({
			onSnapshotUpdated: (snapshot) => void published.push(snapshot),
		})
		projector.ingestEvent(phaseEvent("event-1", 1, "planning"))
		const delayed = projector.getSnapshot(ids.taskId)!
		projector.ingestEvent(phaseEvent("event-2", 2, "working"))
		const current = projector.getSnapshot(ids.taskId)
		const publishedCount = published.length

		expect(projector.ingestSnapshot(delayed).kind).toBe("ignored")
		expect(projector.getSnapshot(ids.taskId)).toEqual(current)
		expect(published).toHaveLength(publishedCount)
	})

	it("accepts a trusted new-turn snapshot when an earlier terminal packet was missed", () => {
		const projector = new AgentLifecycleProjector()
		projector.ingestEvent(phaseEvent("event-1", 1))
		projector.ingestEvent(phaseEvent("event-2", 2))
		const nextTurn = emptySnapshot({ runId: "opaque-run", turnId: "opaque-turn", phase: "planning" })

		// Full snapshots recover a missed terminal packet. Neither opaque IDs nor
		// the lower, restarted sequence establish that this authoritative turn is stale.
		expect(projector.ingestSnapshot(nextTurn).kind).toBe("snapshot_applied")
		expect(projector.getSnapshot(ids.taskId)).toEqual(nextTurn)
	})

	it.each([false, true])("initializes the first event after a terminal turn: %s", (hasPreviousTurn) => {
		const projector = new AgentLifecycleProjector()
		if (hasPreviousTurn) {
			projector.ingestSnapshot(
				emptySnapshot({
					status: "completed",
					lastSequence: 1,
					terminalEventId: "completed-1",
					terminalAt: 1,
					processedEvents: [{ eventId: "completed-1", sequence: 1, fingerprint: "complete" }],
				}),
			)
		}

		const projected = projector.ingestEvent({
			...phaseEvent("next-1", 1, "planning"),
			runId: "run-2",
			turnId: "turn-2",
		})

		expect(projected.kind).toBe("applied")
		expect(projected.previousSnapshot).toBeUndefined()
		expect(projector.getSnapshot(ids.taskId)).toMatchObject({
			runId: "run-2",
			turnId: "turn-2",
			phase: "planning",
			lastSequence: 1,
			status: "in_progress",
		})
	})

	it.each([
		{ previous: "none", sequence: 2, reason: "sequence_gap" },
		{ previous: "completed", sequence: 2, reason: "identity_conflict" },
		{ previous: "in_progress", sequence: 1, reason: "identity_conflict" },
	] as const)("preserves initialization guards: %j", ({ previous, sequence, reason }) => {
		const projector = new AgentLifecycleProjector()
		if (previous !== "none") {
			projector.ingestSnapshot(
				emptySnapshot(
					previous === "completed"
						? {
								status: previous,
								lastSequence: 1,
								terminalEventId: "completed-1",
								terminalAt: 1,
								processedEvents: [{ eventId: "completed-1", sequence: 1, fingerprint: "complete" }],
							}
						: {},
				),
			)
		}
		const before = projector.getSnapshot(ids.taskId)

		const projected = projector.ingestEvent({
			...phaseEvent("next-1", sequence, "planning"),
			runId: "run-2",
			turnId: "turn-2",
		})

		expect(projected.kind).toBe("resync_required")
		expect(projected.request?.reason).toBe(reason)
		expect(projector.getSnapshot(ids.taskId)).toEqual(before)
	})

	it("keeps task streams correlated independently", () => {
		const projector = new AgentLifecycleProjector()
		const taskB = "task-b"

		expect(projector.ingestEvent(phaseEvent("a-1", 1)).kind).toBe("applied")
		expect(projector.ingestEvent(phaseEvent("b-1", 1, "planning", taskB)).kind).toBe("applied")
		expect(projector.ingestEvent(phaseEvent("a-3", 3, "waiting")).kind).toBe("resync_required")
		expect(projector.ingestEvent(phaseEvent("b-2", 2, "waiting", taskB)).kind).toBe("applied")

		expect(projector.getSnapshot(ids.taskId)).toMatchObject({ lastSequence: 1, phase: "working" })
		expect(projector.getSnapshot(taskB)).toMatchObject({ lastSequence: 2, phase: "waiting" })
	})

	it("classifies exact replays and conflicting duplicates without inferring from transcript messages", () => {
		const projector = new AgentLifecycleProjector()
		const first = phaseEvent("event-1", 1)

		expect(projector.ingestEvent(first).kind).toBe("applied")
		expect(projector.ingestEvent(first).kind).toBe("replayed")
		expect(projector.ingestEvent({ ...first, payload: { phase: "planning" } }).kind).toBe("resync_required")
		expect(projector.getSnapshot(ids.taskId)?.phase).toBe("working")

		const messages = [{ ts: 1, type: "say", say: "text", text: "stale transcript" }] as const
		expect(projectAlphaMessageStatus(messages).source).toBe("legacy")
	})
})

describe("lifecycle status projection", () => {
	it.each([{ isAnswered: true }, { partial: true }])(
		"ignores inactive asks in legacy transcript and explicit ask projections: %j",
		(flags) => {
			const ask = { ts: 2, type: "ask" as const, ask: "followup" as const, text: "Question?", ...flags }
			for (const taskAsk of [undefined, ask]) {
				const projection = projectAlphaMessageStatus({
					messages: [
						{ ts: 1, type: "say", say: "text", text: "Initial task" },
						ask,
						{ ts: 3, type: "say", say: "text", text: "Continuing the task" },
					],
					taskAsk,
					taskStatus: TaskStatus.Running,
				})
				expect(projection).toMatchObject({
					lifecycle: TaskLifecycleState.Running,
					isWaitingForInput: false,
				})
				expect(projection.waitingReason).toBeUndefined()
			}
		},
	)

	it("projects active turn phases without promoting a terminal turn to terminal task state", () => {
		const waiting = projectAgentLifecycleSnapshot(emptySnapshot({ phase: "awaiting_approval" }))
		expect(waiting).toMatchObject({
			source: "lifecycle",
			lifecycle: TaskLifecycleState.Waiting,
			historyStatus: "active",
			isWaitingForInput: true,
		})

		const completed = projectAgentLifecycleSnapshot(
			emptySnapshot({
				status: "completed",
				lastSequence: 1,
				terminalEventId: "event-complete",
				terminalAt: 10,
				processedEvents: [{ eventId: "event-complete", sequence: 1, fingerprint: "digest" }],
			}),
		)
		expect(completed).toMatchObject({
			lifecycle: TaskLifecycleState.Running,
			historyStatus: "active",
			isTerminal: false,
			isWaitingForInput: false,
		})
	})
})
