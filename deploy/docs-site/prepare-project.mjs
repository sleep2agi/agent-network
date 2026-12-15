// The static docs build needs the project link, never the production env file.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const pin = JSON.parse(await readFile(new URL('./vercel-project.json', import.meta.url), 'utf8'));

export async function projectLink(env, request = fetch) {
  if (env.VERCEL_PROJECT_ID !== pin.projectId || env.VERCEL_ORG_ID !== pin.orgId) {
    throw new Error('CI project or team differs from deploy/docs-site/vercel-project.json');
  }
  if (!env.VERCEL_TOKEN) throw new Error('Missing deployment credential');
  const url = new URL('/v9/projects/' + encodeURIComponent(pin.projectId), 'https://api.vercel.com');
  url.searchParams.set('teamId', pin.orgId);
  const response = await request(url, {
    headers: { Authorization: 'Bearer ' + env.VERCEL_TOKEN },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  }).catch(() => { throw new Error('Vercel project request failed before a response'); });
  if (!response.ok) {
    // Some invalid tokens also return 403. Never echo arbitrary API messages.
    const code = (await response.json().catch(() => null))?.error?.code;
    if (['invalid_token', 'token_expired', 'expired_token', 'missing_token'].includes(code)) {
      throw new Error(`Vercel project lookup HTTP ${response.status} — check the CI deployment credential (${code})`);
    }
    const reason = ({
      401: 'check the CI deployment credential',
      403: 'check access to the project and team',
      404: 'project not found or not visible to the CI account',
      429: 'rate limited',
    })[response.status] || 'could not read project settings';
    throw new Error(`Vercel project lookup HTTP ${response.status} — ${reason}`);
  }
  const data = await response.json().catch(() => { throw new Error('Invalid Vercel project response'); });
  if (data?.id !== pin.projectId || data.accountId !== pin.orgId || data.name !== pin.projectName) {
    throw new Error('Vercel returned a different project or team');
  }
  // The build is run from docs-site with the repository's own package scripts.
  // Never pass custom remote build commands or arbitrary API fields to the CLI.
  if (!Number.isSafeInteger(data.createdAt) || typeof data.nodeVersion !== 'string' ||
      !/^\d+\.x$/.test(data.nodeVersion) || data.framework !== 'vitepress' || data.rootDirectory || data.outputDirectory ||
      data.installCommand || data.buildCommand || data.devCommand || data.directoryListing) {
    throw new Error('Review changed VitePress defaults before deployment');
  }
  return {
    projectId: pin.projectId, orgId: pin.orgId, projectName: pin.projectName,
    settings: {
      createdAt: data.createdAt, framework: 'vitepress', devCommand: null,
      installCommand: null, buildCommand: null, outputDirectory: null,
      rootDirectory: null, directoryListing: false, nodeVersion: data.nodeVersion,
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const link = await projectLink(process.env);
  const local = new URL('../../docs-site/.vercel/', import.meta.url);
  await mkdir(local, { recursive: true, mode: 0o700 });
  await writeFile(new URL('project.json', local), JSON.stringify(link) + '\n', { flag: 'wx', mode: 0o600 });
  console.log('Verified the anet.sh Vercel project and prepared the local build link.');
}
