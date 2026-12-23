"""Several tabs in one pane, and the ones that need the person, in a pty that plays the terminal.

    split_test.py <launcher> <chrome profile> <state folder> [<cell width>x<cell height>]

SHOW=1 prints what every command answered.
"""
import fcntl, http.server, json, os, pty, re, struct, subprocess, sys, termios, threading, time

launcher, profile, state = sys.argv[1:4]
cell_w, cell_h = (int(v) for v in (sys.argv[4] if len(sys.argv) > 4 else '16x34').split('x'))
COLS, ROWS = 160, 45
home_state = os.path.join(os.environ.get('XDG_STATE_HOME') or os.path.expanduser('~/.local/state'), 'chrome-pane')
if os.path.realpath(state) == os.path.realpath(home_state) or 'Application Support' in os.path.realpath(profile):
    sys.exit('split_test.py runs against a throwaway Chrome only')

# Each page tells where it was clicked and what was typed in it, and has a square that never rests.
def page(name, more=''):
    return ('<!doctype html><title>%s</title><body style="margin:0;font:16px sans-serif"><h1>%s</h1><input id=i aria-label="Field %s" style="position:absolute;left:20px;top:120px;width:200px;height:30px">'
            '<div id=k style="position:absolute;left:20px;top:200px;width:40px;height:40px;background:#000"></div>'
            '<script>onclick=(e)=>{window.at=e.clientX+","+e.clientY};setInterval(()=>{k.style.visibility=k.style.visibility?"":"hidden"},400)</script>%s' % (name, name, name, more))
LOGIN = page('Login', '<form action=/in style="position:absolute;top:260px"><label>Password <input id=pw type=password></label><button>Sign in</button></form>')
# A sign-in in a window of its own, which closes when it is over.
LOGIN += '<button id=w onclick="window.open(\'/win\')" style="position:absolute;top:320px">In a window</button>'
PAGES = {'/win': page('Window'), '/a': page('Alpha'), '/b': page('Beta'), '/c': page('Gamma'), '/login': LOGIN, '/in': page('Signed in')}
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = PAGES.get(self.path.split('?')[0])
        self.send_response(200 if body else 404)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.end_headers()
        self.wfile.write((body or 'not here').encode())
    def log_message(self, *a): pass
server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
site = 'http://127.0.0.1:%d' % server.server_address[1]

env = dict(os.environ, CHROME_PANE_STATE=state, TERM='xterm-256color')
for name in ('HC_TERMINAL_ID', 'HC_SCOPE', 'HC_TERMINAL_SOCKET', 'REX_BLOCK', 'TERN_PANE', 'CHROME_PANE_HOST', 'CHROME_PANE_SOCKET', 'CHROME_PANE_WS'):
    env.pop(name, None)
# Whatever a command starts by itself is started on the throwaway Chrome, never on the person's.
env['CHROME_PANE_USER_DATA_DIR'] = profile
pid, fd = pty.fork()
if pid == 0:
    os.execve(launcher, [launcher, 'view', site + '/a', site + '/b', '--user-data-dir', profile], env)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', ROWS, COLS, 0, 0))
out = b''
answers = True   # whether the terminal says that it has drawn what it was sent, as one that is looked at does
def terminal():
    global out
    tail, answered = b'', set()
    while True:
        try: data = os.read(fd, 1 << 16)
        except OSError: return
        if not data: return
        out += data
        seen, tail = tail + data, (tail + data)[-80:]
        for m in re.finditer(rb'\x1b_Ga=q,i=(\d+),', seen):
            if m.group(1) in answered: continue
            answered.add(m.group(1))
            if len(answered) > 500: answered.clear()
            if answers: os.write(fd, b'\x1b_Gi=' + m.group(1) + b';OK\x1b\\')
        if b'\x1b[16t' in data: os.write(fd, b'\x1b[6;%d;%dt' % (cell_h, cell_w))
        if b'\x1b[?1016$p' in data: os.write(fd, b'\x1b[?1016;1$y')
        if b'\x1b[c' in data: os.write(fd, b'\x1b[?62c')
threading.Thread(target=terminal, daemon=True).start()

def until(test, secs=8.0):
    end = time.time() + secs
    while time.time() < end:
        if test(): return True
        time.sleep(0.05)
    return bool(test())
def shown(what, since=0, secs=8.0): return until(lambda: what in out[since:], secs)
SHOW = os.environ.get('SHOW')
last = ''
def run(*args, stdin=None, timeout=60):
    global last
    r = subprocess.run([launcher, *args], env=env, input=stdin, capture_output=True, text=True, timeout=timeout)
    last = r.stdout + r.stderr
    if SHOW: print('$ chrome-pane %s   [exit %d]\n%s' % (' '.join(args), r.returncode, last.rstrip()))
    return r.returncode, last
def value(expr, path):
    """What an expression is in the page at that address of the site, asked of Chrome and not of the pane."""
    here = os.path.dirname(os.path.abspath(__file__))
    return subprocess.run([os.environ.get('NODE', 'node'), os.path.join(here, 'eval.mjs'), expr, site + path], env=env, capture_output=True, text=True).stdout.strip()
fails = 0
def step(name, ok):
    global fails
    print(('ok   ' if ok else 'FAIL ') + name)
    if not ok:
        fails += 1
        if last: print('     the last command said:\n' + '\n'.join('     | ' + l for l in last.rstrip().split('\n')[:20]))
    return ok
PICTURE = re.compile(rb'\x1b\[(\d+);(\d+)H\x1b_Ga=T,f=100,i=(\d+),p=1,q=2,C=1')
def drawn(since=0):
    """Where pictures, or parts of them, were drawn: (row, col) of each."""
    return [(int(m.group(1)), int(m.group(2))) for m in PICTURE.finditer(out[since:])]
def text_at(row, since=0):
    """What was last written at the start of a line of the pane, without its colours."""
    found = re.findall(rb'\x1b\[%d;(\d+)H((?:\x1b\[[\d;]*m|[^\x1b])*)' % row, out[since:])
    return {int(c): re.sub(rb'\x1b\[[\d;]*m', b'', t).decode('utf8', 'replace') for c, t in found}
def mouse(row, col, x=0, y=0):
    """A click on a cell (from 1), or on the pixel `x`, `y` from its corner."""
    px, py = (col - 1) * cell_w + x + 1, (row - 1) * cell_h + y + 1
    os.write(fd, b'\x1b[<0;%d;%dM' % (px, py)); os.write(fd, b'\x1b[<0;%d;%dm' % (px, py))
def bar():
    """What the pane's bar says."""
    r = subprocess.run([launcher, 'bar'], env=env, capture_output=True, text=True)
    try: return json.loads(r.stdout)
    except ValueError: return {}

step('two addresses: two tabs side by side, a picture of each', until(lambda: {(3, 1), (3, 82)} <= set(drawn()), 20))
until(lambda: '1 Alpha' in text_at(2).get(1, ''), 4)
time.sleep(1.0)
titles = text_at(2)
step('a line over each says which it is: %s' % sorted(t.strip()[:30] for t in titles.values()), ' 1 Alpha' in titles.get(1, '') and ' 2 Beta' in titles.get(82, ''))
n = len(out)
time.sleep(2)
left, right = sum(c <= 80 for _, c in drawn(n)), sum(c >= 82 for _, c in drawn(n))
step('both are live at once: %d and %d pictures in 2 s' % (left, right), left >= 3 and right >= 3)
step('both pages have the size of their place', all(abs(int(value('innerWidth', p) or 0) - 79.5 * cell_w / 2) <= cell_w for p in ('/a', '/b')))

mouse(3, 82, 200, 130)
time.sleep(0.6)
ratio = float(value('devicePixelRatio', '/b') or 1)
at = [float(v) for v in (value('window.at', '/b') or '0,0').split(',')]
step('a click lands in the page under the mouse, where it was made: %s' % at, abs(at[0] - 200 / ratio) <= 1.5 and abs(at[1] - 130 / ratio) <= 1.5 and value('String(window.at)', '/a') == 'undefined')
step('and gives that tab the keyboard: the bar is about it', bar().get('title') == 'Beta')
os.write(fd, b'\x0e')
time.sleep(0.3)
step('ctrl+n goes to the next', bar().get('title') == 'Alpha')
n = len(out)
os.write(fd, b'\x0f')
step('ctrl+o shows the tab in Chrome itself, and the pane stays as it is', shown(b'Opened in Chrome', n, 3) and bar().get('title') == 'Alpha')
def field(path):
    ratio = float(value('devicePixelRatio', path) or 1)
    return round(60 * ratio), round(135 * ratio)
mouse(3, 1, *field('/a')); time.sleep(0.4)
os.write(fd, b'left'); time.sleep(0.5)
step('what is typed goes to that one only', value('i.value', '/a') == 'left' and value('i.value', '/b') == '')

code, text = run('tab')
step('tab: lists what the pane shows, and which the agent acts on', code == 0 and re.search(r'^1 "Alpha" .*\(your commands', text, re.M) is not None and re.search(r'^2 "Beta" [^(]*$', text, re.M) is not None)
code, text = run('close')
step('close: with no tab of its own, the agent leaves the person\'s', code == 0 and 'left as they are' in text and len(bar().get('screens', [])) == 2)
n = len(out)
code, text = run('open', '--beside', site + '/c')
step('open --beside: a third tab, and its page', code == 0 and text.startswith('Gamma') and until(lambda: len({(r, c) for r, c in drawn(n) if r > 20}) > 0))
step('the person\'s keyboard stays where it was', bar().get('title') == 'Alpha')
code, text = run('fill', 'Field Gamma', 'agent')
step('the agent\'s commands act on its own tab', code == 0 and value('i.value', '/c') == 'agent')
os.write(fd, b'!'); time.sleep(0.4)
step('while the person types in another', value('i.value', '/a') == 'left!')
code, text = run('tab', 'beta')
code2, text2 = run('snapshot')
step('tab <text>: the agent goes on to another', code == 0 and code2 == 0 and text2.startswith('Beta'))
code, text = run('tab', 'nothing')
step('tab: one that is not there is said so, with those that are', code == 1 and '"Gamma"' in text)

run('tab', '3')
run('open', site + '/login')
n = len(out)
code, text = run('fill', 'Password', 'x')
step('a password is refused, and the pane asks the person', code == 1 and 'chrome-pane ask' in text and shown('! Type "Password" here'.encode(), n, 3))
step('and the multiplexer is told that it waits for them', shown(b'\x1b]7501;state=blocked:app=chrome', n, 4))
row = max(r for r, c in drawn(n)) if drawn(n) else 24
n = len(out)
login = next((r for r in range(4, ROWS) if any('Type "Password"' in t for t in text_at(r).values())), 0)
mouse(login + 1, 1, 400, 300)
step('once they turn to that tab it does not call any more', shown(b'\x1b]7501;state=idle:app=chrome', n, 4))
done = {}
def asking(): done['r'] = run('ask', 'Sign in, then press Done', '--timeout', '20')
t = threading.Thread(target=asking); t.start()
step('ask: says it in the line over the tab', shown('! Sign in, then press Done'.encode(), n, 5) and t.is_alive())
line = text_at(login)[1]
mouse(login, line.rindex(' Done ') + 2, 4, 4)
t.join(10)
if SHOW: print(line, done)
step('Done: the agent is told, and gets the page', done.get('r', (9,))[0] == 0 and 'the person did it' in done['r'][1] and 'Login' in done['r'][1])
def signing(): done['r'] = run('ask', 'Sign in', '--timeout', '20')
t = threading.Thread(target=signing); t.start()
time.sleep(1.0)
mouse(login + 1, 1, 400, 300); time.sleep(0.2)
value('w.click()', '/login')
step('a window the page opens to sign in is shown in its place, asking the same', until(lambda: '3 Window' in ''.join(text_at(login).values()) or '! Sign in' in text_at(login).get(1, '') and value('1', '/win') == '1', 5))
time.sleep(0.8)
value('window.close()', '/win')
step('and when it closes, the agent still waits', until(lambda: any(s['title'] == 'Login' for s in bar().get('screens', [])), 5) and t.is_alive())
value('document.forms[0].submit()', '/login')
step('nor is a next page the end of it', until(lambda: any(s['title'] == 'Signed in' for s in bar().get('screens', [])), 5) and not time.sleep(0.6) and t.is_alive())
run('bar', 'need-done')
t.join(10)
step('until they say so', done['r'][0] == 0 and 'Signed in' in done['r'][1])
code, text = run('ask', 'Look', '--timeout', '0.6')
step('ask: gives up waiting at its limit, and goes on asking', code == 1 and 'goes on asking' in text)
run('done')
t = threading.Thread(target=signing); t.start(); time.sleep(0.8)
run('done'); t.join(10)
step('a request that was taken back is not one that was done', done['r'][0] == 1 and 'nobody said' in done['r'][1])
step('done: takes it back', until(lambda: 'need' not in bar() and '! Look' not in text_at(login).get(1, ''), 3))

n = len(out)
value('void setTimeout(()=>confirm("Leave the queue?"), 50)', '/b')
step('a question a page asks is marked over its tab', shown('! confirm: Leave the queue?'.encode(), n, 3))
step('and calls the person when nobody answers it', shown(b'\x1b]7501;state=blocked:app=chrome', n, 8))
os.write(fd, b'\x0e'); time.sleep(0.4)
step('ctrl+n goes to the tab that calls first', (bar().get('dialog') or {}).get('message') == 'Leave the queue?')
os.write(fd, b'\r')
step('Enter answers it', until(lambda: not bar().get('dialog'), 3))

# A page whose process dies shows its last picture for ever, unless someone says so.
n = len(out)
run('bar', 'go', 'chrome://crash')
step('a page that crashed is marked, with a button to reload it', shown('! This page crashed'.encode(), n, 5) and b' Reload ' in out[n:])
crashed = next((r, t) for r in (2, login) for t in text_at(r).values() if 'crashed' in t) if b'This page crashed' in out[n:] else (2, 'x Reload')
mouse(crashed[0], (82 if bar().get('title') == 'Beta' or crashed[0] == 2 else 1) + crashed[1].rindex(' Reload ') + 2, 4, 4)
step('which brings it back', until(lambda: 'need' not in bar() and value('document.title', '/b') == 'Beta', 6))

n = len(out)
value('document.title="(1) Alpha"', '/a')
step('a tab whose title counts something new has a mark', until(lambda: '• (1) Alpha' in text_at(2, n).get(1, ''), 4))
mouse(2, 6); time.sleep(0.4)
step('a click on its line turns to it, and the mark goes', bar().get('title') == '(1) Alpha' and '•' not in text_at(2)[1])

n = len(out)
mouse(2, text_at(2)[1].index('⤢') + 1, 4, 4)
step('one tab large: a line with all of them over it', until(lambda: bar().get('zoom') is True and all(w in text_at(2, n).get(1, '') for w in ('Alpha', '2 Beta', '3 Signed in', 'all')), 4))
time.sleep(1.0)
n = len(out)
time.sleep(1.5)
step('and only that one is drawn, at the size of the pane', drawn(n) and all(r >= 3 for r, _ in drawn(n)) and int(value('innerWidth', '/a')) > 1000)
os.write(fd, b'\x0e'); time.sleep(0.5)
step('ctrl+n shows the next one large', bar().get('title') == 'Beta' and bar().get('zoom') is True)
n = len(out)
mouse(2, COLS - 3, 4, 4)
step('all of them again', until(lambda: bar().get('zoom') is False and len({c <= 80 for _, c in drawn(n)}) == 2, 5))

# The person types an address while an agent opens a page: what they type stays the address.
os.write(fd, b'\x0c'); time.sleep(0.3)
os.write(fd, b'exam')
code, text = run('open', '--beside', site + '/c')
os.write(fd, b'ple'); time.sleep(0.4)
step('an address being typed is not lost to the page when an agent opens a tab', code == 0 and any('example' in l for l in text_at(1).values()) and 'ple' not in value('i.value', '/a') + value('i.value', '/b'))
os.write(fd, b'\x1b'); time.sleep(0.3)
# They take that tab out: the agent is told, and touches none of theirs.
gamma = next(s['id'] for s in bar()['screens'] if s['title'] == 'Gamma')
run('bar', 'leave', gamma); until(lambda: len(bar().get('screens', [])) == 3, 3)
code, text = run('press', 'Enter')
step('its tab taken out, an agent acts on no other', code == 2 and 'not in the pane any more' in text)
code, text = run('close')
step('nor closes one', code == 0 and 'out of the pane already' in text and len(bar().get('screens', [])) == 3)
run('tab', 'signed')
code, text = run('attach', 'gamma')
step('attach: one of Chrome\'s own tabs, in the place of the agent\'s and of no other', code == 0 and 'Gamma' in text and [s['title'] for s in bar().get('screens', [])] == ['(1) Alpha', 'Beta', 'Gamma'])

n = len(out)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', ROWS, COLS, 0, 0)); os.kill(pid, 28)
time.sleep(0.5)
step('a size that did not change clears nothing', b'\x1b[2J' not in out[n:])

answers = False
time.sleep(8)
n = len(out)
time.sleep(3)
step('with nobody looking, nothing is drawn: %d pictures in 3 s' % len(drawn(n)), len(drawn(n)) <= 1)
answers = True
n = len(out)
step('someone looks again: every tab is drawn', until(lambda: {c <= 80 for _, c in drawn(n)} == {True, False}, 5))

os.write(fd, b'\x14'); time.sleep(0.6)
n0 = len(out)
os.write(fd, b'\x1b'); time.sleep(0.8)
code, text = run('close')
step('close: takes only the agent\'s tab out', code == 0 and 'Took your tab out' in text and until(lambda: len(bar().get('screens', [])) == 2, 3))
run('stop')
step('the bridge gone, the pane stays and says so', shown(b'Reconnecting in 1s', n0, 5))
n = len(out)
step('it connects again by itself, with the same tabs', until(lambda: {(3, 1), (3, 82)} <= set(drawn(n)), 12) and [s['title'] for s in bar().get('screens', [])] == ['(1) Alpha', 'Beta'])
code, text = run('tab')
step('and none of them is the agent\'s, whose own is gone', code == 0 and 'your commands' not in text)
code, text = run('close', '--all')
step('close --all: closes the pane', code == 0 and shown(b'\x1b[?1049l', n, 5))
try: os.waitpid(pid, 0)
except ChildProcessError: pass
sys.exit(1 if fails else 0)
