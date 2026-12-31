/**
 * Fuzzy matching utilities.
 * Matches if all query characters appear in order (not necessarily consecutive).
 * Lower score = better match.
 */

export interface FuzzyMatch {
	matches: boolean;
	score: number;
}

export function fuzzyMatch(query: string, text: string): FuzzyMatch {
	const queryLower = query.toLowerCase();
	const textLower = text.toLowerCase();

	const scoreFrom = (normalizedQuery: string, start: number): FuzzyMatch => {
		if (normalizedQuery.length === 0) return { matches: true, score: 0 };
		if (normalizedQuery.length > textLower.length) return { matches: false, score: 0 };

		let queryIndex = 0;
		let score = 0;
		let lastMatchIndex = start - 1;
		let consecutiveMatches = 0;

		while (queryIndex < normalizedQuery.length) {
			const i = textLower.indexOf(normalizedQuery[queryIndex]!, lastMatchIndex + 1);
			if (i === -1) return { matches: false, score: 0 };

			const isWordBoundary = i === 0 || /[\s\-_./:]/.test(textLower[i - 1]!);
			if (lastMatchIndex === i - 1) {
				consecutiveMatches++;
				score -= consecutiveMatches * 5;
			} else {
				consecutiveMatches = 0;
				if (lastMatchIndex >= start) score += (i - lastMatchIndex - 1) * 2;
			}
			if (isWordBoundary) score -= 10;
			score += i * 0.1;
			lastMatchIndex = i;
			queryIndex++;
		}

		if (normalizedQuery === textLower) score -= 100;
		return { matches: true, score };
	};

	const matchQuery = (normalizedQuery: string): FuzzyMatch => {
		const primary = scoreFrom(normalizedQuery, 0);
		if (!primary.matches || normalizedQuery.length < 2) return primary;

		// Greedy matching can take a model word's letters from unrelated earlier words. Re-score from every occurrence of
		// the leading word/version run so queries like opus55 anchor at claude-opus-5-5.
		const anchor = normalizedQuery.match(/^(?:[a-z]{2,}|[0-9]{2,})/)?.[0] ?? normalizedQuery;
		let best = primary;
		for (let start = textLower.indexOf(anchor); start !== -1; start = textLower.indexOf(anchor, start + 1)) {
			const candidate = scoreFrom(normalizedQuery, start);
			if (candidate.matches && candidate.score < best.score) best = candidate;
		}
		return best;
	};

	const primaryMatch = matchQuery(queryLower);
	const parts = queryLower.match(/^([a-z]+)([0-9]+)$/) ?? queryLower.match(/^([0-9]+)([a-z]+)$/);
	if (!parts) return primaryMatch;

	const swappedMatch = matchQuery(`${parts[2]}${parts[1]}`);
	if (!swappedMatch.matches) return primaryMatch;
	const swappedScore = swappedMatch.score + 5;
	if (primaryMatch.matches && primaryMatch.score <= swappedScore) return primaryMatch;
	return { matches: true, score: swappedScore };
}

/**
 * Filter and sort items by fuzzy match quality (best matches first).
 * Supports whitespace- and slash-separated tokens: all tokens must match.
 */
export function fuzzyFilter<T>(items: T[], query: string, getText: (item: T) => string): T[] {
	if (!query.trim()) {
		return items;
	}

	const tokens = query
		.trim()
		.split(/[\s/]+/)
		.filter((t) => t.length > 0);

	if (tokens.length === 0) {
		return items;
	}

	const results: { item: T; totalScore: number }[] = [];

	for (const item of items) {
		const text = getText(item);
		let totalScore = 0;
		let allMatch = true;

		for (const token of tokens) {
			const match = fuzzyMatch(token, text);
			if (match.matches) {
				totalScore += match.score;
			} else {
				allMatch = false;
				break;
			}
		}

		if (allMatch) {
			results.push({ item, totalScore });
		}
	}

	results.sort((a, b) => a.totalScore - b.totalScore);
	return results.map((r) => r.item);
}
