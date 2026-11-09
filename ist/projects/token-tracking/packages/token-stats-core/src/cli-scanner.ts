/**
 * CLI token scanner orchestration.
 *
 * Provider-specific readers live in their own packages. This module depends on
 * the reader registry rather than concrete reader implementations.
 */

import {
  scanRegisteredTokenProvider,
  scanRegisteredTokenReaders,
} from './reader-registry.js';
import type {
  CliProvider,
  CliScanOptions,
  CliScanResult,
} from './types.js';

export async function scanCliProvider(
  provider: CliProvider,
  options: CliScanOptions = {}
): Promise<CliScanResult> {
  return scanRegisteredTokenProvider(provider, options) as Promise<CliScanResult>;
}

export async function scanAllCliProviders(
  options: CliScanOptions = {}
): Promise<CliScanResult[]> {
  return scanRegisteredTokenReaders(options) as Promise<CliScanResult[]>;
}
