import { describe, expect, it } from 'vitest';
import { config, setMode } from './config';

describe('module state polluter', () => {
  it('mutates shared module state without restoring it', () => {
    setMode('polluted');
    expect(config.mode).toBe('polluted');
  });
});
