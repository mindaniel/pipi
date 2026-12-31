// Shape of a clinemin provider module: a factory that builds a model by id.

/** What a web provider module returns: a model factory (an AI SDK LanguageModelV2 at runtime). */
export interface ProviderFactoryResult {
	model: (modelId: string) => unknown;
	buildStreamConfig?: (...args: unknown[]) => Record<string, unknown>;
}
