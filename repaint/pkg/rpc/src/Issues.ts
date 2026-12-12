/**
 * Explains schema failures without echoing the rejected values.
 *
 * @param issues The schema's issues.
 * @returns One line naming each failing path.
 */
export function describeIssues(
	issues: readonly { path: PropertyKey[]; message: string }[]
): string {
	return issues
		.slice(0, 5)
		.map(issue => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
		.join("; ");
}
