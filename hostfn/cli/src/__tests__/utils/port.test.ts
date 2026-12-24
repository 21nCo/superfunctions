import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serverSetupCommand } from '../../commands/server/setup.js';
import { ConfigLoader } from '../../config/loader.js';
import { RuntimeRegistry } from '../../runtimes/registry.js';
import { Logger } from '../../utils/logger.js';
import { parsePort, validatePort } from '../../utils/validation.js';

vi.mock('../../utils/logger.js', () => ({
  Logger: {
    header: vi.fn(),
    kv: vi.fn(),
    br: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    log: vi.fn(),
  },
}));

vi.mock('ora', () => ({ default: () => ({ start: () => ({}) }) }));

function expectRefusedOnce(typed: string) {
  expect(vi.mocked(Logger.error).mock.calls).toEqual([[`Invalid port number: ${typed}`]]);
  expect(vi.mocked(Logger.info).mock.calls).toEqual([['Port must be between 1 and 65535']]);
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parsePort', () => {
  it.each([
    ['1', 1],
    ['80', 80],
    ['3000', 3000],
    ['0080', 80],
    ['65535', 65535],
  ])('reads %j as %i', (typed, port) => {
    expect(parsePort(typed)).toBe(port);
    expect(Logger.error).not.toHaveBeenCalled();
  });

  it.each([
    '', 'abc', '8080abc', '3000.5', '1e3', '0x50', ' 80', '80\n', '-1', '+80', '0', '000', '65536', '0065536',
  ])('refuses %j and prints it once as typed', typed => {
    expect(parsePort(typed)).toBeUndefined();
    expectRefusedOnce(typed);
  });
});

describe('validatePort', () => {
  it.each([NaN, 80.5])('refuses %d', port => {
    expect(validatePort(port)).toBe(false);
    expectRefusedOnce(String(port));
  });
});

describe('serverSetupCommand', () => {
  // Throwing from the adapter ends the command before it writes a script file.
  const generateSetupScript = vi.fn();
  const setup = (port: string) => serverSetupCommand('test-user@host.example.test', {
    env: 'production', nodeVersion: '20', port, redis: false,
  });

  beforeEach(() => {
    generateSetupScript.mockImplementation(() => {
      throw new Error('test stop');
    });
    vi.spyOn(ConfigLoader, 'exists').mockReturnValue(false);
    vi.spyOn(RuntimeRegistry, 'get').mockReturnValue(
      { generateSetupScript } as unknown as ReturnType<typeof RuntimeRegistry.get>,
    );
    vi.spyOn(process, 'exit').mockImplementation(code => {
      throw new Error(`exit ${code}`);
    });
  });

  it.each(['abc', '8080abc'])('stops with exit code 1 for port %s', async port => {
    await expect(setup(port)).rejects.toThrow('exit 1');
    expectRefusedOnce(port);
    expect(ConfigLoader.exists).not.toHaveBeenCalled();
    expect(RuntimeRegistry.get).not.toHaveBeenCalled();
  });

  it('gives the parsed port to the summary and the runtime adapter', async () => {
    await expect(setup('8080')).rejects.toThrow('test stop');
    expect(Logger.kv).toHaveBeenCalledWith('Port', '8080');
    expect(generateSetupScript).toHaveBeenCalledWith('20', expect.objectContaining({ port: 8080 }));
  });
});
