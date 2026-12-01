// A stand-in for `rpf forge --bootstrap-fd 3` that speaks the same fds (test/backend.ts). FAKE_MODE picks a
// behavior: ok (ready, then a clean exit when fd 3 closes), crash (ready, then exit 1), conflict (conflict, exit 75),
// silent (never ready), stubborn (ready, ignores fd 3 closing), stubborn-tree (stubborn, with a child that started a
// detached grandchild; FAKE_TREE names a file that gets both pids). FAKE_MARK names a file written on a clean exit.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { Socket } from 'node:net';

const mode = process.env.FAKE_MODE || 'ok';
if (mode === 'stubborn-tree') {
    // The child starts the grandchild detached (out of any job object, as a tool shell's background command), prints
    // its pid and stays.
    const script =
        "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});" +
        'c.unref();console.log(c.pid);setInterval(()=>{},1000);';
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.once('data', (d) =>
        writeFileSync(process.env.FAKE_TREE, JSON.stringify({ child: child.pid, grandchild: parseInt(String(d), 10) }))
    );
}
const control = new Socket({ fd: 4, readable: false, writable: true });
control.on('error', () => {});
const send = (m) => control.write(JSON.stringify(m) + '\n');
// A socket, as rpf reads it (a file stream on a Windows pipe blocks process.exit; see rpf's forge-host.ts).
const input = new Socket({ fd: 3, readable: true, writable: false });
input.setEncoding('utf8');
let buf = '';
let boot = null;
input.on('data', (d) => {
    buf += d;
    if (boot || !buf.includes('\n')) return;
    boot = JSON.parse(buf.slice(0, buf.indexOf('\n')));
    console.log(`fake ${mode} got bootstrap v${boot.version} open=${boot.open || ''}`);
    const ready = {
        type: 'ready',
        url: 'http://127.0.0.1:1',
        port: 1,
        pid: process.pid,
        path: boot.open ? '/p/x' : '/',
        run: 'r',
        csrf: 'c',
    };
    if (mode === 'ok' || mode.startsWith('stubborn')) send(ready);
    if (mode === 'crash') {
        send(ready);
        setTimeout(() => process.exit(1), 30);
    }
    if (mode === 'conflict') {
        send({ type: 'conflict', holder: { pid: 1, kind: 'browser', version: 'x', startedAt: 'y', port: 2 } });
        setTimeout(() => process.exit(75), 30);
    }
    if (mode === 'ok') setTimeout(() => send({ type: 'focus', path: '/p/y' }), 20);
});
input.on('end', () => {
    if (mode.startsWith('stubborn')) return;
    if (process.env.FAKE_MARK) writeFileSync(process.env.FAKE_MARK, 'clean');
    control.end(() => process.exit(0));
});
setInterval(() => {}, 1000);
