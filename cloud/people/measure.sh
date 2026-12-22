#!/bin/bash
set -euo pipefail
artifact="$RUNNER_TEMP/bundle"
trap 'sudo journalctl -u "bench*" -u "init[0-9]*" -u fixture -o cat --no-pager | grep -E "^(stream |Bad reply|.*EADDRINUSE|.*ENOSPC|[A-Za-z]*Error|Failed at step|.*: (Failed with result|Main process exited|A process of this unit has been killed))" | tail -40 >&2' ERR
root="$RUNNER_TEMP/release"
bash cloud/bundle/install.sh service "$artifact" "$root" "$SOURCE" "$(sha256sum "$artifact/company.tgz" | cut -d' ' -f1)" >&2
bash cloud/bundle/install.sh worker "$artifact" "$RUNNER_TEMP/worker" "$SOURCE" "$(jq -er .opencodeSha256 "$artifact/manifest.json")" >&2
sudo mv "$root" /opt/release
sudo chmod -R a+rX /opt/release
sudo install -m755 "$RUNNER_TEMP/worker/opencode" /opt/opencode
sudo install -m644 cloud/people/measure.mjs /opt/release/
echo "### $1 servers on Ubuntu 24.04 · [run $GITHUB_RUN_ID]($GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID)"
echo
echo "Probe $REVISION · bundle $SOURCE · OpenCode $(jq -r .opencode "$artifact/manifest.json")"
echo
echo "Archive $(stat -c%s "$artifact/company.tgz") bytes."
sudo python3 -u - "$1" <<'PY'
import os, json, time, subprocess as sp
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

N = int(os.sys.argv[1])
ids = list(range(1, N+1))
workers = ids[:{1:1,5:3,10:5}[N]]
release = Path('/opt/release')
config = dict(autoupdate=False, enabled_providers=['fixture'], model='fixture/sample',
    provider=dict(fixture=dict(npm='@ai-sdk/openai-compatible', name='Fixture',
        options=dict(baseURL='http://127.0.0.1:18080/v1', apiKey='fixture'),
        models=dict(sample=dict(name='sample',limit=dict(context=32768,output=8192))))))
agent = json.loads((release/'cloud/worker/provider.json').read_text())
agent[0].update(command='/opt/fixture', env=dict(OPENCODE_CONFIG_CONTENT=json.dumps(config),
    OPENCODE_DISABLE_AUTOUPDATE='1', OPENCODE_DISABLE_MODELS_FETCH='1', OPENCODE_CLIENT='acp'))
Path('/opt/provider.json').write_text(json.dumps(agent))
Path('/opt/fixture').write_text('#!/bin/sh\nexec /opt/opencode "$@"\n')
Path('/opt/fixture').chmod(0o755)
def run(*args):
    sp.run(args, check=True)
def output(*args):
    return sp.check_output(args, text=True).strip()
def home(i): return Path(f'/home/sample{i}')
def unit(i): return f'bench{i}.service'
def group(i): return Path('/sys/fs/cgroup/system.slice')/unit(i)
def size(path): return round(int(output('du','-sk',path).split()[0])/1024, 2)
def mem():
    m = {k:int(v.split()[0]) for k,v in (l.split(':') for l in Path('/proc/meminfo').read_text().splitlines())}
    return tuple(round(v/1024) for v in (m['MemTotal'],m['MemTotal']-m['MemAvailable'],m['SwapTotal']-m['SwapFree']))
def read(i, key): return int((group(i)/key).read_text())
def mib(v): return round(v/1048576,1)
def snapshot(i):
    g = group(i)
    stat = dict(l.split() for l in (g/'memory.stat').read_text().splitlines())
    current = read(i,'memory.current')
    procs = []
    for path in g.rglob('cgroup.procs'):
        for pid in path.read_text().split():
            p = Path('/proc')/pid
            try:
                args = (p/'cmdline').read_bytes().decode(errors='replace').split('\0')
                label = (p/'comm').read_text().strip()
                for key in ['--mcp-stdio','opencode','measure.mjs','plugin-host-worker','plugin-worker','daemon-bundle','bb-host-daemon.js','bb-app.js','server/dist','host-daemon/dist','bb.js']:
                    if any(key in a for a in args[:4]):
                        label = key
                        break
                pss = next(int(l.split()[1]) for l in (p/'smaps_rollup').read_text().splitlines() if l.startswith('Pss:'))
                procs.append((pss,label))
            except (FileNotFoundError,ProcessLookupError,StopIteration):
                continue
    assert procs
    names = ', '.join(f'{name} {round(kb/1024)}' for kb,name in sorted(procs,reverse=True)[:5])
    return [mib(current),mib(int(stat['anon'])),mib(int(stat['file'])),round(sum(k for k,_ in procs)/1024,1),names]
def table(head, rows):
    print('\n| ' + ' | '.join(head.split()) + ' |')
    print('|'+'---|'*len(head.split()))
    for row in rows: print('| ' + ' | '.join(map(str,row)) + ' |')
    print(flush=True)
def wait_for(key, which, limit=200):
    until = time.time()+limit
    while time.time()<until:
        if all((home(i)/key).stat().st_size if (home(i)/key).exists() else False for i in which):
            return {i:float((home(i)/key).read_text())/1000 for i in which}
        if any((home(i)/'error').exists() for i in which): break
        time.sleep(.1)
    raise RuntimeError('missing '+key+' '+str([i for i in which if not (home(i)/key).exists()]))
def launch(i, mode):
    run('systemd-run','--quiet',*(['--wait'] if mode=='bootstrap' else []),
        '-p','NetworkNamespacePath=/run/netns/loop','-p','MemoryAccounting=yes',
        '-p','WorkingDirectory='+str(home(i)), '-p','User=sample'+str(i),
        '--unit',f'init{i}' if mode=='bootstrap' else unit(i),
        release/'bin/node',release/'measure.mjs',mode,str(i))
def start():
    for i in ids: (home(i)/'ready').unlink(missing_ok=True)
    t = time.time()
    with ThreadPoolExecutor(N) as pool:
        list(pool.map(lambda i:launch(i,'start'),ids))
    ready = wait_for('ready',ids)
    return t, ready

cpu = next(l.split(':')[1].strip() for l in Path('/proc/cpuinfo').read_text().splitlines() if 'model name' in l)
print(f'{cpu}, {len(os.sched_getaffinity(0))} vCPU, {mem()[0]} MiB RAM. Disk and RAM in MiB, times in seconds.')
print(f"Unpacked server {round(size(release)-size(release/'measure.mjs'),2)}, OpenCode {size('/opt/opencode')}.")
run('ip','netns','add','loop')
run('ip','-n','loop','link','set','lo','up')
run('systemd-run','--quiet','-p','NetworkNamespacePath=/run/netns/loop','-p','DynamicUser=yes',
    '--unit','fixture',release/'bin/node',release/'measure.mjs','model')
source = (release/'service.mjs').read_text()
for i in ids:
    run('useradd','-m','-s','/bin/bash',f'sample{i}')
    home(i).chmod(0o700)
    (release/f'service{i}.mjs').write_text(source.replace('38886',str(21000+i)).replace('38896',str(21100+i)))
with ThreadPoolExecutor(min(N,3)) as pool:
    list(pool.map(lambda i:launch(i,'bootstrap'),ids))
baseline = mem()[1]
t, ready = start()
startup = {i:round(ready[i]-t,2) for i in ids}
print('Ready',startup,file=os.sys.stderr,flush=True)
disk = {i:[size(home(i)/'data'),size(home(i))] for i in ids}
print('Largest directories in the first home:', sorted(
    [(size(p),str(p.relative_to(home(1)))) for p in home(1).glob('*') if p.is_dir()],reverse=True)[:4])
time.sleep(max(0,max(ready.values())+180-time.time()))
_,idle,swap = mem()
rest = {i:snapshot(i) for i in ids}
print(f'Host used (total less available) before start {baseline}, at rest {idle}, swap used {swap}.')
print('Rest 180 seconds after all services passed startup checks. Home includes Data.')
table('ID Ready Group Anon File PSS Largest-processes(PSS) Data Home',[
    [i,startup[i],*rest[i],*disk[i]] for i in ids])
peak, fds, high = {}, {}, {}
for i in workers:
    try:
        f = (group(i)/'memory.peak').open('r+')
        f.write('1'); f.flush()
        fds[i] = f
    except OSError: pass
    peak[i] = 0
    high[i] = []
begin = time.time()
for i in workers: Path(f'/run/work{i}').touch()
last = 0
hostpeak = 0
while time.time()-begin<180:
    sample = time.time()-last>=2
    hostpeak = max(hostpeak,mem()[1])
    for i in workers:
        peak[i] = max(peak[i],read(i,'memory.current'))
        if sample:
            s = snapshot(i)
            if not high[i] or s[3]>high[i][3]: high[i] = s
    if sample: last = time.time()
    if all((home(i)/'end').exists() for i in workers): break
    if any((home(i)/'error').exists() for i in workers): break
    time.sleep(.05)
end = wait_for('end',workers,1)
for i,f in fds.items():
    f.seek(0)
    peak[i] = int(f.read())
assert min(end.values())-begin>=60
print(f'{len(workers)} turns, three reads each. Group peaks via '+('memory.peak' if len(fds)==len(workers) else '50 ms samples')+f', host peak {hostpeak}, PSS samples every 2 seconds.')
table('ID Turn Group-peak PSS-max Largest-processes(PSS) Data Home',[
    [i,round(end[i]-begin,2),mib(peak[i]),*high[i][3:],size(home(i)/'data'),size(home(i))] for i in workers])
for delay in (300,605):
    rows = []
    for i in sorted(workers,key=end.get):
        time.sleep(max(0,end[i]+delay-time.time()))
        rows.append([i,delay,*snapshot(i)])
    table('ID After Group Anon File PSS Largest-processes(PSS)',rows)
print('Concurrent restart, new short turn on every server. All times from the common start.')
run('systemctl','stop',*map(unit,ids))
Path('/run/quick').touch()
t, ready = start()
first = wait_for('first',ids)
table('ID Restart-ready First-model-answer',[
    [i,round(ready[i]-t,2),round(first[i]-t,2)] for i in ids])
PY
