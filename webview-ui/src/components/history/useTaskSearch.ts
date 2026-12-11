import { useState, useEffect, useMemo } from "react"
import { Fzf } from "fzf"
import { getTaskDisplayName } from "@alpha-code/types"

import { highlightFzfMatch } from "@/utils/highlight"
import { useExtensionState } from "@/context/ExtensionStateContext"

type SortOption = "newest" | "oldest" | "mostExpensive" | "mostTokens" | "mostRelevant"

export const useTaskSearch = () => {
	const { taskHistory } = useExtensionState()
	const [searchQuery, setSearchQuery] = useState("")
	const [sortOption, setSortOption] = useState<SortOption>("newest")
	const [lastNonRelevantSort, setLastNonRelevantSort] = useState<SortOption | null>("newest")

	useEffect(() => {
		if (searchQuery && sortOption !== "mostRelevant" && !lastNonRelevantSort) {
			setLastNonRelevantSort(sortOption)
			setSortOption("mostRelevant")
		} else if (!searchQuery && sortOption === "mostRelevant" && lastNonRelevantSort) {
			setSortOption(lastNonRelevantSort)
			setLastNonRelevantSort(null)
		}
	}, [searchQuery, sortOption, lastNonRelevantSort])

	const presentableTasks = useMemo(() => {
		return taskHistory.filter((item) => item.ts && item.task)
	}, [taskHistory])

	const hasSearchQuery = !!searchQuery
	const fzf = useMemo(() => {
		if (!hasSearchQuery) return null

		return new Fzf(presentableTasks, {
			selector: (item) => {
				const name = getTaskDisplayName(item)
				return name === item.task ? name : `${name}\n${item.task}`
			},
		})
	}, [presentableTasks, hasSearchQuery])

	const searchResults = useMemo(() => {
		if (!searchQuery || !fzf) return presentableTasks

		return fzf.find(searchQuery).map((result) => {
			// Fzf returns UTF-16 offsets into its NFC-normalized selector string.
			const displayName = getTaskDisplayName(result.item).normalize()
			const positions = Array.from(result.positions).filter((position) => position < displayName.length)

			return {
				...result.item,
				highlight: positions.length ? highlightFzfMatch(displayName, positions) : undefined,
				workspace: result.item.workspace,
			}
		})
	}, [presentableTasks, searchQuery, fzf])

	const tasks = useMemo(() => {
		if (sortOption === "mostRelevant" && hasSearchQuery) return [...searchResults]

		return [...searchResults].sort((a, b) => {
			switch (sortOption) {
				case "oldest":
					return (a.ts || 0) - (b.ts || 0)
				case "mostExpensive":
					return (b.totalCost || 0) - (a.totalCost || 0)
				case "mostTokens":
					const aTokens = (a.tokensIn || 0) + (a.tokensOut || 0) + (a.cacheWrites || 0) + (a.cacheReads || 0)
					const bTokens = (b.tokensIn || 0) + (b.tokensOut || 0) + (b.cacheWrites || 0) + (b.cacheReads || 0)
					return bTokens - aTokens
				case "mostRelevant":
				case "newest":
				default:
					return (b.ts || 0) - (a.ts || 0)
			}
		})
	}, [searchResults, hasSearchQuery, sortOption])

	return {
		tasks,
		searchQuery,
		setSearchQuery,
		sortOption,
		setSortOption,
		lastNonRelevantSort,
		setLastNonRelevantSort,
	}
}
