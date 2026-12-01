import { describe, expect, it } from 'vitest';
import { parseSshG } from '../src/adapters/ssh-config';

describe('parseSshG', () => {
  it('reads OrbStack’s effective config as reported on a Mac', () => {
    const c = parseSshG(
      [
        'user hb-shop-develop-d2ba',
        'hostname 127.0.0.1',
        'port 32222',
        'identityfile ~/.orbstack/ssh/id_ed25519',
        'forwardagent no',
        "proxycommand '/Applications/OrbStack.app/Contents/Frameworks/OrbStack Helper.app/Contents/MacOS/OrbStack Helper' ssh-proxy-fdpass 501 /Users/dev",
        'localforward 8080 [localhost]:80',
        'localforward 9090 [localhost]:90',
      ].join('\n'),
    );
    expect(c.get('forwardagent')).toEqual(['no']);
    expect(c.get('port')).toEqual(['32222']);
    expect(c.get('localforward')).toHaveLength(2);
    expect(c.get('proxycommand')?.[0]).toContain('ssh-proxy-fdpass');
  });
});
