import re, json, time, subprocess as sp, xml.etree.ElementTree as ET, pathlib
def adb(*args):
    return sp.check_output(['adb',*map(str,args)])
def shell(*args):
    return adb('shell',*args)
def snap():
    shell('uiautomator','dump','/sdcard/check.xml')
    return [n.attrib for n in ET.fromstring(adb('exec-out','cat','/sdcard/check.xml')).iter('node')]
def labels(n):
    return [n.get(k,'') for k in ['text','content-desc','hint']]
def find(label,timeout=22,exact=False,last=False):
    end=time.time()+timeout
    while time.time()<end:
        try:
            nodes=snap()
        except Exception:
            time.sleep(1)
            continue
        found = [n for n in nodes if any((label==s if exact else label in s) for s in labels(n))]
        if found:
            print('Found',label,flush=True)
            return found[-1 if last else 0]
        time.sleep(1)
    raise RuntimeError('Missing '+label)
def press(n):
    l,t,r,b=map(int,re.findall(r'\d+',n['bounds']))
    shell('input','tap',(l+r)//2,(t+b)//2)
    time.sleep(1.0)
def tap(label,**kw):
    press(find(label,**kw))
def shot(name):
    (folder/(name+'.png')).write_bytes(adb('exec-out','screencap','-p'))
folder=pathlib.Path('/tmp/paired-output')
folder.mkdir(exist_ok=True)
code=''
try:
    time.sleep(6)
    tap('Add environment')
    time.sleep(2)
    form=[n for n in snap() if n['class']=='android.widget.EditText']
    assert len(form)==2, len(form)
    press(form[0])
    shell('input','text','127.0.0.1:3981')
    shell('input','keyevent','KEYCODE_BACK')
    time.sleep(1)
    press([n for n in snap() if n['class']=='android.widget.EditText'][1])
    raw=sp.check_output(['node','apps/server/src/bin.ts','auth','pairing','create','--base-dir','/tmp/bot-test','--json']).decode()
    code=json.loads(raw[raw.index('{'):raw.rindex('}')+1])['credential']
    assert re.fullmatch('[a-zA-Z0-9_-]+',code)
    shell('input','text',code)
    shell('input','keyevent','KEYCODE_BACK')
    time.sleep(1)
    button=[n for n in snap() if 'Add environment' in labels(n) and n.get('clickable')=='true']
    if button: press(button[0])
    else: tap('Add environment',last=True)
    time.sleep(4)
    nodes=snap()
    print('After pairing', [s for n in nodes for s in labels(n) if s and not n['class'].endswith('EditText') and code not in s][:30],flush=True)
    if not any('Bot groups' in str(labels(n)) for n in nodes) and any('Chats' in str(labels(n)) for n in nodes):
        tap('Chats')
        time.sleep(2)
        nodes=snap()
    if not any('Bot groups' in str(labels(n)) for n in nodes) and any('Bots' in labels(n) for n in nodes):
        tap('Bots',exact=True)
    find('Bot groups',timeout=15)
    shot('01-connected')
    tap('Bot groups')
    find('Device review')
    find('President Bot')
    find('Bot-to-bot message')
    shot('02-groups')
    tap('Device review',exact=True)
    find('No group messages yet')
    shot('03-group')
    import sqlite3
    db=sqlite3.connect('file:/tmp/bot-test/userdata/statev2.sqlite?mode=ro', uri=True)
    fields=[n for n in snap() if n['class']=='android.widget.EditText']
    assert len(fields)==1,len(fields)
    press(fields[0])
    shell('input','text','AndroidBrief942')
    shell('input','keyevent','KEYCODE_BACK')
    time.sleep(1)
    tap('Send',exact=True,last=True)
    for i in range(12):
        if db.execute("select 1 from bot_dispatches where group_id='team' and recipient_id='bot-0' and thread_id='launch-check-thread' and sent=1").fetchone():break
        time.sleep(1)
    else: raise RuntimeError('No confirmed delivery to President Bot')
    print('Server confirmed Android brief delivered to President Bot',flush=True)
    find('Brief',timeout=20)
    find('AndroidBrief942',timeout=14)
    print('The group conversation shows the brief',flush=True)
    shot('04-group-brief')
    shell('input','keyevent','KEYCODE_BACK')
    time.sleep(2)
    shell('input','keyevent','KEYCODE_BACK')
    time.sleep(2)
    tap('Reviewer')
    time.sleep(3)
    shot('05-bot-chat')
    tap('Check my release')
    for i in range(12):
        if db.execute("select 1 from orchestration_v2_projection_messages where thread_id='launch-check-other' and payload_json like '%biggest risks%'").fetchone():break
        time.sleep(1)
    else: raise RuntimeError('The starter was not sent')
    print('The starter button sent its prompt',flush=True)
    shot('06-starter-sent')
except Exception:
    if not code:
        shot('form')
    try:
        shown=[s for n in snap() for s in labels(n) if s and not n['class'].endswith('EditText') and (not code or code not in s)]
        print(shown[:60])
        if 'Bot groups' in str(shown) and 'Pairing code' not in str(shown): shot('debug')
    except Exception: pass
    raise

