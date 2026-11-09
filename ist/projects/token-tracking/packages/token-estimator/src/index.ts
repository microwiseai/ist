/**
 * Open, replaceable token estimation helpers.
 *
 * This is deliberately small and dependency-free. It is meant as a fallback
 * for CLI logs that store text but not provider-reported usage. Projects can
 * replace this with a model-specific tokenizer later without changing scanner
 * call sites.
 */

export interface TokenEstimate {
  tokens: number;
  chars: number;
  method: string;
}

export interface TokenEstimateOptions {
  /**
   * Approximate ASCII chars per token. English/code commonly lands around 4.
   */
  asciiCharsPerToken?: number;
  /**
   * Approximate non-ASCII chars per token. Korean/CJK text is denser.
   */
  nonAsciiCharsPerToken?: number;
}

export function estimateTokensFromText(
  text: string,
  options: TokenEstimateOptions = {}
): TokenEstimate {
  const asciiCharsPerToken = options.asciiCharsPerToken ?? 4;
  const nonAsciiCharsPerToken = options.nonAsciiCharsPerToken ?? 1.5;

  let ascii = 0;
  let nonAscii = 0;

  for (const char of text) {
    if (/\s/.test(char)) continue;
    if (char.charCodeAt(0) <= 0x7f) ascii++;
    else nonAscii++;
  }

  return {
    tokens: Math.ceil(ascii / asciiCharsPerToken + nonAscii / nonAsciiCharsPerToken),
    chars: text.length,
    method: `heuristic ascii/${asciiCharsPerToken} + nonAscii/${nonAsciiCharsPerToken}`,
  };
}
