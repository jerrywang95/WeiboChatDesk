"""Build a fixture with registry and shortcut changes removed, then install twice in a new folder."""

def verify():
    import tempfile, subprocess, pathlib, json, urllib.request
    here = pathlib.Path(__file__).resolve().parent
    import os
    root = pathlib.Path(tempfile.mkdtemp(dir=here / 'target', prefix='installer-test-')).resolve()
    assert root.is_relative_to((here / 'target').resolve())
    print(root, flush=True)
    program = root / '安装 目录'
    data = root / '聊天 数据'
    base = root / 'app.weibochatdesk.desktop'
    (base / 'account-101').mkdir(parents=True)
    # 已登记账号的 messages.db 必须是真实的本程序 SQLite 库（文本伪装现在会按归属冲突中止）
    import sqlite3
    fixture_db = root / 'fixture-messages.db'
    con = sqlite3.connect(fixture_db)
    con.executescript(
        'CREATE TABLE messages (mid TEXT PRIMARY KEY, gid TEXT, sender_id TEXT, sender_name TEXT, text TEXT, created_at INTEGER);'
        'CREATE TABLE groups (gid TEXT PRIMARY KEY, name TEXT);'
        'CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);'
        "INSERT INTO config VALUES ('owner','fixture');"
    )
    con.commit()
    con.close()
    fixture_bytes = fixture_db.read_bytes()
    (base / 'account-101' / 'messages.db').write_bytes(fixture_bytes)
    # 数据归属新规：未登记且无证据的 account-<n> 目录不再迁移；这里按真实安装给账号清单登记（合法已登记账号）
    (base / 'accounts.json').write_text(json.dumps({"v": 1, "last": "101", "accounts": [
        {"uid": "101", "name": "fixture", "profile": "login-webview"}]}), encoding='utf8')
    (base / 'offline').mkdir()
    (base / 'offline' / 'instance.lock').touch()
    script = (here / 'installer.nsi').read_text('utf-8-sig')
    lines = []
    for line in script.splitlines():
        cmd = line.strip().split(' ')[0]
        if cmd in ('CreateShortcut', 'ReadRegStr', 'WriteRegStr', 'DeleteRegKey', 'DeleteRegValue', 'InstallDirRegKey', 'OutFile'):
            continue
        if cmd == 'InstallDir':
            lines += ['InstallDir "' + str(program) + '"']
            continue
        if cmd == 'SetCompressor':
            line = 'SetCompress off'
        if 'StrCpy $DataDir "' in line:
            line = '  StrCpy $DataDir "' + str(data) + '"'
        if 'StrCmp $INSTDIR $0 0 files' in line:
            line = '  StrCmp $INSTDIR "' + str(program) + '" 0 files'
        if '$SMPROGRAMS' in line or '$DESKTOP' in line:
            continue
        if 'StrCmp $DataDir "" 0 +2' in line:
            continue
        lines.append(line.replace('$LOCALAPPDATA', str(root)))
    lines.insert(1, 'OutFile "' + str(root / 'fixture.exe') + '"')
    test = root / 'isolated.nsi'
    test.write_text('\n'.join(lines), encoding='utf-8-sig')
    subprocess.run([here / 'target/tools/nsis-3.13/makensis.exe', '/NOCD', '/V2', '/DNATIVE', '/DVERSION=test', test], check=True, cwd=here)
    for i in range(2):
        subprocess.run([root / 'fixture.exe', '/S'], timeout=100, check=True)
        assert (data / 'account-101/messages.db').read_bytes() == fixture_bytes
        assert (program / 'native.exe').exists()
        assert not list(program.rglob('*.py*'))
        assert not list(program.rglob('python*'))
        assert (program / 'runtime/media/ffmpeg.exe').exists()
        env = {'SystemRoot': os.environ['SystemRoot'], 'PATH': os.environ['SystemRoot'] + '\\System32'}
        with subprocess.Popen([program / 'native.exe', data / 'offline'], env=env, cwd=program, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
            try:
                child.stdin.write(b'{"action":"demo"}\n')
                child.stdin.flush()
                url = json.loads(child.stdout.readline())['url']
                browser = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor())
                browser.open(url, timeout=5).close()
                with browser.open(url.partition('/open/')[0] + '/api/bootstrap', timeout=5) as response:
                    boot = json.load(response)
                    assert boot['demo'] and len(boot['groups']) == 2
            finally:
                child.stdin.close()
                child.wait(timeout=8)
        # Never connect to external services in this fixture.
        account = data / 'account-98765'
        account.mkdir(exist_ok=True)
        config = account / 'config.json'
        if not i:
            config.write_text(json.dumps(dict(live_enabled=False, catchup_mode='off', download_media=False)), encoding='utf8')
        request = dict(action='enter', uid='98765', name='fixture', cookie='test-only-fake', picked=[dict(id='12345', name='synthetic')])
        with subprocess.Popen([program / 'native.exe', data], env=env, cwd=program, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
            try:
                child.stdin.write((json.dumps(request) + '\n').encode())
                child.stdin.flush()
                reply = json.loads(child.stdout.readline())
                assert reply['profile'] == 'account-98765'
                url = reply['url']
                browser = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor())
                browser.open(url, timeout=5).close()
                api = url.partition('/open/')[0] + '/api/'
                with browser.open(api + 'bootstrap', timeout=5) as response:
                    boot = json.load(response)
                    assert not boot['demo'] and boot['live']['state'] == 'disabled'
                    assert boot['send']['own_uid'] == 98765 and boot['send']['enabled']
                    assert 'test-only-fake' not in json.dumps(boot)
                with browser.open(api + 'messages?gid=12345', timeout=5) as response:
                    assert json.load(response)['items'] == []
                check = '(Get-Process -Id %d).Modules | ForEach-Object { $_.ModuleName }' % child.pid
                modules = subprocess.check_output(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', check], creationflags=subprocess.CREATE_NO_WINDOW, timeout=15).lower()
                assert b'native.exe' in modules and b'python' not in modules and (b'.pyd' not in modules)
                print('Loaded modules checked', len(modules.splitlines()), flush=True)
                assert 'test-only-fake' not in config.read_text('utf8')
                if i:
                    assert prior != boot['send']['cred']
                prior = boot['send']['cred']
            finally:
                child.stdin.close()
                child.wait(timeout=8)
        print('account startup without Python ok', flush=True)
        print('install', i, 'ok', flush=True)
    (program / 'important.txt').write_text('stay')
    backup_like = data / 'WeiboChatDesk-backup-silent-test'
    backup_like.mkdir(exist_ok=True)
    (backup_like / 'keep.txt').write_text('backup-stay')
    subprocess.run([program / 'Uninstall.exe', '/S', '_?=' + str(program)], timeout=90, check=True)
    import time
    for _ in range(200):
        if not (program / 'WeiboChatDesk.exe').exists():
            break
        time.sleep(0.1)
    assert not (program / 'WeiboChatDesk.exe').exists()
    assert (program / 'important.txt').read_text() == 'stay'
    assert (data / 'account-101/messages.db').read_bytes() == fixture_bytes
    assert (backup_like / 'keep.txt').read_text() == 'backup-stay'
    print('uninstall ok, data and historical backups retained')
if __name__ == '__main__':
    verify()
