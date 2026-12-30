// hap-nodejs reads its version through import.meta, which is not available when Jest loads it as CommonJS.
export function libraryVersion(): string {
  return '0.0.0-test';
}
