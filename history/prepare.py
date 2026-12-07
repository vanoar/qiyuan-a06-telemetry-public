"""Prepare only the opted-in flavor, entirely inside the build staging area."""
import json
from pathlib import Path
import re
import runpy
import shutil
import sys
import xml.etree.ElementTree as ET

root = Path(__file__).resolve().parents[1]
here = root / 'history'
server = root / 'server/qiyuan'
static = server / 'static'


def once(text, old, new):
    if text.count(old) != 1:
        raise ValueError('History integration point changed: ' + old[:60])
    return text.replace(old, new)


def fields(package, channels):
    meter = dict(channels)
    meter.update(dict.fromkeys(['soc.soc', 'fuel_left_percent', 'mileage.dtedisplay', 'fuel_left_dte'], '0x8001'))
    props = ['ID_DRIVE_TOTAL_MILE_VALUE', 'ID_DRIVE_REEV_TOTAL_MILE_VALUE',
             'ID_ENERGY_VEHICLE_FUEL_STATUS', 'ID_ENERGY_VEHICLE_CNSE_STATUS',
             'ID_DRIVE_SPEED_VALUE', 'ID_LIGHT_BREAK_STATUS', 'ID_OTHER_TANK_TURN_SWITCH',
             'ID_DRIVE_ENGINE_RUN_STATUS', 'ID_ENERGY_BCU_STATUS']
    cases = ''.join(f'case "{key}":return "{topic}".equals(topic);\n' for key, topic in meter.items())
    properties = ''.join(f'case "{key}":\n' for key in props)
    return f"""package {package};
final class HistoryFields {{
    static boolean accept(String source,String key,String topic,int area){{
        if("meter".equals(source))switch(key){{{cases}default:return false;}}
        if("property".equals(source)&&area==0)switch(key){{{properties}return true;default:return false;}}
        return "virtual".equals(source)&&("vehicle.drive.totalMileageFuel".equals(key)
            ||"vehicle.drive.totalMileageElectricity".equals(key));
    }}
}}
"""


def adapter(book='{}'):
    obs = runpy.run_path(str(server / 'observations.py'))
    trips = runpy.run_path(str(server / 'trips.py'))
    zone = trips.get('MSK')
    config = dict(channels=obs['CHANNEL'], packets=obs['PACKETS'],
                  offset=int(zone.utcoffset(None).total_seconds()*1000) if zone else 0)
    js = (here / 'local.js').read_text()
    js = once(js, '/* TRIP_LOGIC */', (here / 'trips.js').read_text())
    js = once(js, '/* OBSERVATION_LOGIC */', (here / 'observations.js').read_text())
    js = once(js, '/* HISTORY_CONFIG */{}', json.dumps(config))
    return once(js, '/* HISTORY_WARNINGS */{}', book)


def viewer(book):
    page = (static / 'index.html').read_text()
    css = (static / 'style.css').read_text() + """
    #retention{margin-bottom:16px}#retention label{display:flex;align-items:center;gap:10px}
    #days{width:112px}#geo{width:24px;accent-color:var(--mint)}
    #confirmPolicy,#consequence,#storageStatus,#retention .muted{margin:12px 0}
    #erase,#consequence{color:#ffb9a8}#storageStatus{color:var(--mint)}
    header h1{margin-right:auto}nav{overflow-x:auto}nav button{white-space:nowrap}
    button,select,input{min-height:48px}body{overscroll-behavior:none}
    """
    page = once(page, '<link rel="stylesheet" href="/style.css">',
                """<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><style>""" + css + '</style>')
    page = once(page, '<header>', '<header><button class="secondary" id="closeViewer">‹ К автомобилю</button>')
    page = once(page, '</h1>', '</h1><button class="secondary" id="policy" aria-controls="retention" aria-expanded="false">Хранение</button>')
    page = once(page, '</header>', '</header>' + (here / 'settings.html').read_text())
    page = page.replace('Только LAN / VPN', 'Локальная история на этом устройстве').replace(' target="_blank"', '')
    page = page.replace('При недоступном интернете отправка пропускается без очереди.', 'Запись на устройстве работает без интернета.')
    app = (static / 'app.js').read_text()
    line, = [s for s in app.splitlines() if s.startswith('async function api(')]
    app = once(app, line, 'const api=LocalHistory.api;')
    app = once(app, '\nguard(refresh);', '\n// Initial refresh runs after storage policy is loaded.')
    app = app.replace("+' · принято '+date(r.received)", '')
    app = app.replace('Нужна версия приложения с диагностикой запуска и успешная отправка после двух минут работы.',
                      'Проверка записывается при первом автоопросе после запуска.')
    app = app.replace("Здесь собраны сообщения за всё время.", "Здесь собраны сообщения за доступный срок хранения.")
    app = adapter(book) + '\n' + app + '\n' + (here / 'settings.js').read_text() + "\nguard(async()=>{await refresh();show('history');});"
    for name in ['startup-guide.js', 'signal-guide.js', 'app.js']:
        code = app if name == 'app.js' else (static / name).read_text()
        if '</script' in code.lower() or 'fetch(' in code:
            raise ValueError('Unexpected executable content in ' + name)
        page = once(page, f'<script src="/{name}"></script>', '<script>\n' + code + '\n</script>')
    return page


def prepare(stage, assets):
    source = stage / 'history-src'
    target = stage / 'history-assets'
    shutil.copytree(root / 'src', source)
    shutil.copytree(assets, target)
    manifest = (root / 'AndroidManifest.xml').read_text()
    package = ET.fromstring(manifest).attrib['package']
    folder = source / package.replace('.', '/')
    activity = '  <activity android:name=".HistoryActivity" android:exported="false" />\n'
    (stage / 'AndroidManifest.xml').write_text(once(manifest, ' </application>', activity+' </application>'))
    for path in here.glob('*.java'):
        (folder / path.name).write_text(once(path.read_text(), '__APP_PACKAGE__', package))
    channels = runpy.run_path(str(server / 'observations.py'))['CHANNEL']
    (folder / 'HistoryFields.java').write_text(fields(package, channels))
    main = folder / 'MainActivity.java'
    marker = 'public final class Actions {'
    main.write_text(once(main.read_text(), marker, marker + """
        @JavascriptInterface public void history(){
            main.post(()->{if(visible)startActivity(new Intent(MainActivity.this,HistoryActivity.class));});
        }"""))
    service = folder / 'TelemetryService.java'
    java = once(service.read_text(), 'if(uploader==null||!uploader.enabled())return;',
                'boolean upload=uploader!=null&&uploader.enabled();')
    java = once(java, 'uploader.send(event,deadline);', 'HistoryStore.save(this,event);if(upload)uploader.send(event,deadline);')
    java = once(java, 'Сбор включён · без истории', 'Сбор включён · локальная история')
    service.write_text(java)
    dash = target / 'dashboard.html'
    html = dash.read_text()
    book = re.search(r'^const localWarnings=(.*);$',html,re.M).group(1)
    if book.startswith('/*'):
        book = '{}'
    json.loads(book)
    marker = '<button class="secondary" id="settings"'
    html = once(html, marker, '<button class="secondary" id="openHistory">История</button>' + marker)
    html = once(html, 'История не сохраняется.', 'Срок хранения и запись координат настраиваются в разделе «История».')
    html = once(html, '</html>', """<script>document.getElementById('openHistory').onclick=()=>VehicleActions.history();</script></html>""")
    dash.write_text(html)
    (target / 'history.html').write_text(viewer(book))


if __name__ == '__main__':
    prepare(Path(sys.argv[1]), Path(sys.argv[2]))
