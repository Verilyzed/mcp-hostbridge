import { sandboxProviderContract } from '@hostbridge/provider-contract';
import { FakeSandboxProvider } from '../src';

sandboxProviderContract('fake', async () => ({
  provider: new FakeSandboxProvider(),
  hostFolder: '/tmp/project',
  sandboxName: 'hb-contract',
  image: 'ubuntu',
}));
