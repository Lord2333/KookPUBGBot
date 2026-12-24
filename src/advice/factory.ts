import {
  LlmAdviceProvider,
  type LlmConfigWithPrivacy,
  type LlmProviderRuntimeOptions,
} from './llm-advice-provider.js';
import { RuleBasedAdviceProvider } from './rule-provider.js';
import type {
  AdviceLogger,
  AdviceMode,
  AdviceProvider,
  MatchAdviceContext,
  PlayerAdvice,
} from './types.js';

export { LlmAdviceProvider, type LlmConfigWithPrivacy, type LlmProviderRuntimeOptions };

export class NoopAdviceProvider implements AdviceProvider {
  readonly name = 'off';

  async generate(_context: MatchAdviceContext): Promise<PlayerAdvice[]> {
    return [];
  }
}

/**
 * Placeholder provider reserved for future LLM integration.
 *
 * When ADVICE_MODE=llm is configured without LLM connection settings, this
 * provider intentionally makes zero external network calls and delegates review
 * generation to the built-in RuleBasedAdviceProvider so match reporting
 * continues seamlessly.
 */
export class ReservedLlmAdviceProvider implements AdviceProvider {
  readonly name = 'llm-reserved';
  private readonly fallback: AdviceProvider;

  constructor(fallback: AdviceProvider = new RuleBasedAdviceProvider()) {
    this.fallback = fallback;
  }

  async generate(context: MatchAdviceContext): Promise<PlayerAdvice[]> {
    return this.fallback.generate(context);
  }
}

export function createAdviceProvider(
  mode: AdviceMode,
  logger: AdviceLogger,
  llmConfig?: LlmConfigWithPrivacy,
  options?: LlmProviderRuntimeOptions,
): AdviceProvider {
  switch (mode) {
    case 'rules':
      return new RuleBasedAdviceProvider();
    case 'off':
      return new NoopAdviceProvider();
    case 'llm':
      if (!llmConfig) {
        logger.warn(
          'ADVICE_MODE=llm is configured without LLM settings; falling back to built-in rule-based advice provider.',
        );
        return new ReservedLlmAdviceProvider();
      }
      if (!options?.getRuntimeSettings && llmConfig.scope === 'daily') {
        return new RuleBasedAdviceProvider();
      }
      return new LlmAdviceProvider({
        llmConfig,
        logger,
        fallback: new RuleBasedAdviceProvider(),
        ...(options ?? {}),
      });
    default: {
      const unexpected: never = mode;
      throw new Error(`Unsupported advice mode: ${String(unexpected)}`);
    }
  }
}
