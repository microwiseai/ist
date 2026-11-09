import type {
  TokenProvider,
  TokenReaderAdapter,
  TokenScanOptions,
  TokenScanResult,
} from '@ist/token-reader-types';

const readers = new Map<TokenProvider, TokenReaderAdapter>();

export function registerTokenReader(reader: TokenReaderAdapter): void {
  readers.set(reader.provider, reader);
}

export function registerTokenReaders(list: TokenReaderAdapter[]): void {
  for (const reader of list) {
    registerTokenReader(reader);
  }
}

export function clearTokenReaders(): void {
  readers.clear();
}

export function getRegisteredTokenReader(
  provider: TokenProvider
): TokenReaderAdapter | undefined {
  return readers.get(provider);
}

export function listRegisteredTokenReaders(): TokenReaderAdapter[] {
  return Array.from(readers.values());
}

export async function scanRegisteredTokenProvider(
  provider: TokenProvider,
  options: TokenScanOptions = {}
): Promise<TokenScanResult> {
  const reader = getRegisteredTokenReader(provider);
  if (!reader) {
    return {
      provider,
      sessions: [],
      scannedPaths: [],
      warnings: [`No token reader registered for provider: ${provider}`],
    };
  }

  return reader.scan(options);
}

export async function scanRegisteredTokenReaders(
  options: TokenScanOptions = {}
): Promise<TokenScanResult[]> {
  return Promise.all(listRegisteredTokenReaders().map((reader) => reader.scan(options)));
}
