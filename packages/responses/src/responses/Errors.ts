export class ResponseTemplateCompilationError extends Error {
	/**
	 * The template path containing the invalid value.
	 */
	public readonly path: readonly (number | string)[];

	/**
	 * Creates a response template compilation error.
	 *
	 * @param message A description of the invalid template construct.
	 * @param path The template path containing the invalid value.
	 */
	public constructor(message: string, path: readonly (number | string)[] = []) {
		super(message);

		this.name = "ResponseTemplateCompilationError";
		this.path = [...path];
	}
}
