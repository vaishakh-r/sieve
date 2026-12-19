import type { SieveApi } from '../shared/api';

declare global {
  interface Window {
    sieve: SieveApi;
  }
}

export const api: SieveApi = window.sieve;
