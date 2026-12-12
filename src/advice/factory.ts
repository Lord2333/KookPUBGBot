import { RuleBasedAdviceProvider } from './rule-provider.js';
import type {
  AdviceLogger,
  AdviceMode,
  AdviceProvider,
  MatchAdviceContext,
  PlayerAdvice,
} from './types.js';

export class NoopAdviceProvider implements AdviceProvider {
  readonly name = 'off';

  async generate(_context: MatchAdviceContext): Promise<PlayerAdvice[]> {
    return [];
  }
}

/**
 * Placeholder provider reserved for future LLM integration.
 *
 * In v1, this provider intentionally makes zero external network calls and
 * delegates review generation to the built-in RuleBasedAdviceProvider so
 * match reporting continues seamlessly if ADVICE_MODE=llm is configured.
 * Future versions can swap in an LLM implementation adhering to AdviceProvider
 * using the sanitized MatchAdviceContext.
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

export function createAdviceProvider(mode: AdviceMode, logger: AdviceLogger): AdviceProvider {
  switch (mode) {
    case 'rules':
      return new RuleBasedAdviceProvider();
    case 'off':
      return new NoopAdviceProvider();
    case 'llm':
      logger.warn(
        'ADVICE_MODE=llm is reserved for future versions and not enabled in v1; falling back to built-in rule-based advice provider.',
      );
      return new ReservedLlmAdviceProvider();
    default: {
      const unexpected: never = mode;
      throw new Error(`Unsupported advice mode: ${String(unexpected)}`);
    }
  }
}
