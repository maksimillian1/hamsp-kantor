// Records KANTOR running on the HAMSP kind cluster: tenants created in the platform's admin,
// their users signing in to KANTOR through Zitadel and the API Gateway, data kept per tenant,
// and a tenant suspended in the admin losing access to KANTOR.
//
//   HAMSP_TENANTS=/path/to/ha-multitenant-saas-platform/prototype/.tenants.json npm run record
//
// The video goes to videos/kantor-on-hamsp.mp4.
import { execFileSync } from 'node:child_process';
import { createSign, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

const cfgPath = process.env.HAMSP_TENANTS;
if (!cfgPath) throw new Error('set HAMSP_TENANTS to the platform\'s prototype/.tenants.json');
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
const ISSUER = cfg.issuer;
const ADMIN = cfg.admin.url;
const KANTOR = cfg.kantor.url;
const superAdmin = cfg.admin.users.find((u) => u.roles.includes('super-admin'));

const OUT = join(import.meta.dirname, 'videos');
const CLIPS = join(OUT, 'clips');
rmSync(CLIPS, { recursive: true, force: true });
mkdirSync(CLIPS, { recursive: true });

const run = Date.now().toString(36).slice(-4);
const acme = { tenant: `Acme ${run}`, user: `anna-${run}`, given: 'Anna', family: 'Acme', project: 'Acme roadmap' };
const globex = { tenant: `Globex ${run}`, user: `bob-${run}`, given: 'Bob', family: 'Globex', project: 'Globex launch' };
for (const t of [acme, globex]) t.password = `Demo-${randomBytes(6).toString('hex')}-1!`;

// ── Zitadel API as the IAM admin (the same key the platform's e2e tests use) ──

function iamAdminKey() {
  const raw = execFileSync('kubectl', ['-n', 'zitadel', 'get', 'secret', 'iam-admin', '-o', 'jsonpath={.data.iam-admin\\.json}']);
  return JSON.parse(Buffer.from(raw.toString(), 'base64').toString());
}

async function iamAdminToken() {
  const key = iamAdminKey();
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: key.keyId })}.${b64({ iss: key.userId, sub: key.userId, aud: ISSUER, iat: now, exp: now + 60 })}`;
  const sig = createSign('RSA-SHA256').update(input).sign(key.key).toString('base64url');
  const res = await fetch(`${ISSUER}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      scope: 'openid urn:zitadel:iam:org:project:id:zitadel:aud',
      assertion: `${input}.${sig}`,
    }),
  });
  if (!res.ok) throw new Error(`IAM admin token: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

async function zitadel(token, method, path, body) {
  const res = await fetch(ISSUER + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

async function orgIdOf(token, name) {
  const found = await zitadel(token, 'POST', '/v2/organizations/_search', {
    queries: [{ nameQuery: { name, method: 'TEXT_QUERY_METHOD_EQUALS' } }],
  });
  const id = found.result?.[0]?.id;
  if (!id) throw new Error(`no organization named ${name}`);
  return id;
}

// A person in the tenant's organization who signs in with a password.
async function createPerson(token, t) {
  const orgId = await orgIdOf(token, t.tenant);
  const { userId } = await zitadel(token, 'POST', '/v2/users/human', {
    organization: { orgId },
    username: t.user,
    profile: { givenName: t.given, familyName: t.family },
    email: { email: `${t.user}@example.invalid`, isVerified: true },
    password: { password: t.password, changeRequired: false },
  });
  t.userId = userId;
}

// ── browser helpers ──

async function caption(page, text) {
  await page.evaluate((t) => {
    let el = document.getElementById('hamsp-demo-caption');
    if (!el) {
      el = document.createElement('div');
      el.id = 'hamsp-demo-caption';
      el.style.cssText =
        'position:fixed;left:16px;right:16px;bottom:16px;z-index:2147483647;padding:12px 18px;border-radius:8px;' +
        'background:rgba(17,24,39,.88);color:#fff;font:600 18px/1.4 system-ui,sans-serif;pointer-events:none';
      document.body.appendChild(el);
    }
    el.textContent = t;
  }, text);
  await page.waitForTimeout(1800);
}

async function signIn(page, login, password) {
  await page.getByRole('textbox').first().fill(login);
  await page.getByRole('button', { name: /continue/i }).click();
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole('button', { name: /continue/i }).click();
  // Login V2 may offer to set up a second factor once.
  const skip = page.getByRole('button', { name: /skip/i });
  if (await skip.isVisible({ timeout: 3000 }).catch(() => false)) await skip.click();
}

let browser;
let clip = 0;

// One clip per scene; storageState carries the Zitadel and admin cookies into the next scene.
async function scene(state, fn) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    recordVideo: { dir: CLIPS, size: { width: 1280, height: 800 } },
    storageState: state ?? undefined,
  });
  const page = await ctx.newPage();
  try {
    await fn(page);
  } catch (err) {
    await page.screenshot({ path: join(OUT, `failed-scene-${clip + 1}.png`) });
    throw err;
  } finally {
    const saved = await ctx.storageState();
    const video = page.video();
    await ctx.close();
    clip += 1;
    renameSync(await video.path(), join(CLIPS, `${String(clip).padStart(2, '0')}.webm`));
    state = saved;
  }
  return state;
}

async function adminTenants(page) {
  await page.goto(ADMIN);
  if (page.url().startsWith(ISSUER)) await signIn(page, superAdmin.username, superAdmin.password);
  await page.waitForURL(`${ADMIN}/**`);
  // After sign-in the admin opens its overview, whatever page was asked for.
  await page.getByRole('link', { name: 'Tenants', exact: true }).click();
  await page.waitForURL(`${ADMIN}/tenants**`);
  await page.getByRole('button', { name: 'New tenant' }).waitFor();
}

async function openTenant(page, t) {
  await adminTenants(page);
  await page.getByRole('link', { name: t.tenant }).first().click();
  await page.getByRole('heading', { name: t.tenant }).waitFor();
}

async function kantorProjects(page, t) {
  await page.goto(KANTOR);
  if (page.url().startsWith(ISSUER)) await signIn(page, t.user, t.password);
  await page.waitForURL(`${KANTOR}/**`);
  await page.goto(`${KANTOR}/operational/projects`);
  await page.getByRole('button', { name: 'Buat project' }).first().waitFor({ timeout: 30000 });
}

async function createProject(page, name) {
  await page.getByRole('button', { name: 'Buat project' }).first().click();
  await page.getByPlaceholder('Q2 Operational Revamp').fill(name);
  await page.getByRole('dialog').getByRole('button', { name: 'Buat project' }).click();
  await page.getByText(name).first().waitFor();
}

// ── the video ──

browser = await chromium.launch({ slowMo: 120 });
let admin = null;
let anna = null;
let bob = null;

admin = await scene(admin, async (page) => {
  await adminTenants(page);
  await caption(page, 'HAMSP admin: the platform super admin creates two tenants');
  for (const t of [acme, globex]) {
    await page.getByRole('button', { name: 'New tenant' }).click();
    await page.getByLabel('Name').fill(t.tenant);
    await page.getByLabel("First admin's email").fill(`owner-${t.user}@example.invalid`);
    await page.getByRole('button', { name: 'Create' }).click();
    await page.getByRole('cell', { name: t.tenant }).first().waitFor({ timeout: 120000 });
  }
  await caption(page, `${acme.tenant} and ${globex.tenant} are active: each has its own Zitadel organization`);
});

const token = await iamAdminToken();
await createPerson(token, acme);
await createPerson(token, globex);

admin = await scene(admin, async (page) => {
  await page.goto(`${ADMIN}/users`);
  await page.getByPlaceholder('Username, name or email').fill(run);
  await page.getByRole('cell', { name: acme.user }).first().waitFor();
  await caption(page, `A person in each tenant: ${acme.user} (${acme.tenant}) and ${globex.user} (${globex.tenant})`);
});

anna = await scene(anna, async (page) => {
  await page.goto(KANTOR);
  await caption(page, 'KANTOR has no sign-in of its own: it sends the user to the platform\'s Zitadel');
  await signIn(page, acme.user, acme.password);
  await page.waitForURL(`${KANTOR}/**`);
  await caption(page, `Signed in as ${acme.user}. Every API call goes through the HAMSP API Gateway, which sets the tenant and the user`);
  await kantorProjects(page, acme);
  await createProject(page, acme.project);
  await caption(page, `${acme.tenant} creates "${acme.project}"`);
});

bob = await scene(bob, async (page) => {
  await kantorProjects(page, globex);
  await caption(page, `${globex.user} of ${globex.tenant}: the projects of ${acme.tenant} are not here`);
  await createProject(page, globex.project);
  await caption(page, `${globex.tenant} has only its own project`);
});

anna = await scene(anna, async (page) => {
  await kantorProjects(page, acme);
  await page.getByText(acme.project).first().waitFor();
  await caption(page, `Back as ${acme.user}: only "${acme.project}"; ${globex.tenant}'s data stays with ${globex.tenant}`);
});

admin = await scene(admin, async (page) => {
  await openTenant(page, acme);
  await caption(page, `HAMSP admin: suspend ${acme.tenant}`);
  await page.getByRole('button', { name: 'Suspend' }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Suspend' }).click();
  await page.getByText(/suspended/i).first().waitFor({ timeout: 60000 });
  await caption(page, `${acme.tenant} is suspended`);
});

anna = await scene(anna, async (page) => {
  await page.goto(`${KANTOR}/operational/projects`);
  if (page.url().startsWith(ISSUER)) await signIn(page, acme.user, acme.password).catch(() => {});
  await page.waitForTimeout(6000);
  await caption(page, `${acme.user} no longer gets into KANTOR: the platform blocks the suspended tenant`);
});

bob = await scene(bob, async (page) => {
  await kantorProjects(page, globex);
  await page.getByText(globex.project).first().waitFor();
  await caption(page, `${globex.tenant} keeps working`);
});

admin = await scene(admin, async (page) => {
  await openTenant(page, acme);
  await page.getByRole('button', { name: 'Resume' }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Resume' }).click();
  await page.getByText(/active/i).first().waitFor({ timeout: 60000 });
  await caption(page, `HAMSP admin: ${acme.tenant} is resumed`);
});

anna = await scene(anna, async (page) => {
  await kantorProjects(page, acme);
  await page.getByText(acme.project).first().waitFor({ timeout: 60000 });
  await caption(page, `${acme.user} is back in KANTOR, with ${acme.tenant}'s data`);
});

await browser.close();

const clips = readdirSync(CLIPS).filter((f) => f.endsWith('.webm')).sort();
const list = join(CLIPS, 'list.txt');
writeFileSync(list, clips.map((f) => `file '${join(CLIPS, f)}'`).join('\n'));
const mp4 = join(OUT, 'kantor-on-hamsp.mp4');
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list,
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '25', mp4]);
console.log(`video: ${mp4}`);
console.log(`tenants: ${acme.tenant}, ${globex.tenant}; users: ${acme.user}, ${globex.user}`);
