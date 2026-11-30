#!/usr/bin/env python3
"""把各科整理好的課本目錄（來源：各縣市課程計畫平台）合併成 data/units/<學年>-<學期>.json。
用法：python3 tools/make-units.py 115 1 zh.json math.json sci.json soc.json life.json
每本輸出：{year,term,subject,publisher,grade,word,units:[{no,title}],verified,sources,note}
國語以「課」為單位（一年級首冊的編號加 A，名稱寫明首冊）；生活以「主題」為單位；其他以「單元」為單位。"""
import json, sys, os
year, term, files = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
out = []
for f in files:
    for b in json.load(open(f, encoding='utf-8')):
        if b.get('year') != year or b.get('term') != term: continue
        subj = b['subject']; units = []
        if subj == 'zh':
            word = '課'
            for u in b['units']:
                first = u.get('book') == '首冊'
                for l in u.get('lessons') or []:
                    if not l.get('title'): continue
                    units.append({'no': ('A%s' % l['no']) if first else str(l['no']),
                                  'title': ('首冊第 %s 課 %s' % (l['no'], l['title'])) if first else l['title']})
        else:
            word = '主題' if subj == 'life' else '單元'
            # 沒有編號的項目（加油小站、數學園地、探究實作等）不放進對應表
            units = [{'no': str(u['no']), 'title': u['title']} for u in b['units'] if u.get('title') and u.get('no') is not None]
        assert len({u['no'] for u in units}) == len(units), (subj, b['publisher'], b['grade'], '編號重複')
        assert all(len(u['title']) <= 40 and len(u['no']) <= 4 for u in units) and len(units) <= 40
        out.append({'year': year, 'term': term, 'subject': subj, 'publisher': b['publisher'], 'grade': b['grade'],
                    'word': word, 'units': units, 'verified': bool(b.get('verified')),
                    'sources': b.get('sources', []), 'note': b.get('note', '')})
out.sort(key=lambda b: (b['subject'], b['publisher'], b['grade']))
os.makedirs('data/units', exist_ok=True)
path = 'data/units/%d-%d.json' % (year, term)
json.dump(out, open(path, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(path, len(out), '本；未確認', sum(not b['verified'] for b in out), '本')
