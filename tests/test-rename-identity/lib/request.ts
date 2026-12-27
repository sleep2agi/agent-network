const [path, token, flag, body] = Bun.argv.slice(2);
if (flag && flag !== '-d') throw Error('expected -d');
const res = await fetch(`http://127.0.0.1:9200${path}`, {
  method: body ? 'POST' : 'GET', body, redirect: 'error',
  signal: AbortSignal.timeout(5000),
  headers: {
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  },
});
console.log(await res.text());
if (!res.ok) process.exitCode = 1;
