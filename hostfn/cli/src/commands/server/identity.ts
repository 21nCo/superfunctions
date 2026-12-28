import ora from 'ora';
import { Logger } from '../../utils/logger.js';
import { readServerIdentity } from '../../core/ssh.js';
import { KNOWN_HOSTS_SETTING } from '../../core/server-identity.js';

/** Check a server's identity without signing in, and print the value automatic runs need */
export async function serverIdentityCommand(host: string): Promise<void> {
  Logger.header('Server Identity');

  const spinner = ora('Asking the server for its identity...').start();
  try {
    const identity = await readServerIdentity(host, { spinner, ignoreSetting: true });
    spinner.succeed('Identity confirmed');
    Logger.br();
    for (const [label, value] of identity.summary) Logger.kv(label, value);
    Logger.br();
    Logger.info(`For automatic deploys, add this line to ${KNOWN_HOSTS_SETTING}:`);
    Logger.log(identity.settingValue);
  } catch (error) {
    spinner.fail('Could not confirm the server\'s identity');
    throw error;
  }
}
