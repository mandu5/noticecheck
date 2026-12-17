import json,time
from pathlib import Path
from notice import resolve
def examples():
    for i in range(30):
        category=i%5
        route=f'R{i}'
        stop=f'Bay{i//5}'
        first=f'07:{i:02d}'
        second=f'08:{i+5:02d}'
        a=dict(id=f'{i}a',route=route,stop=stop,dir='N',revision=1,text='출발 '+first,**{'from':'2026-12-01'})
        b=dict(a,id=f'{i}b',revision=2,text='Departure '+second)
        if category==1: b['route']='Express'
        if category==2: b['from']='2026-12-18'
        if category==3: b['revision']=1
        if category==4: b['text']='Departure pending'
        expected=[('answer',second,[b['id']]),('answer',first,[a['id']]),('answer',first,[a['id']]),('conflict',None,[a['id'],b['id']]),('no evidence',None,[b['id']])][category]
        for direction in ['북행','north']:
            yield ('dev' if i<10 else 'test'),dict(question=f'{route} {stop} {direction} 2026-12-17',notices=[a,b]),expected

if __name__=='__main__':
    rows=[]
    for split,data,expected in examples():
        t=time.perf_counter_ns()
        r=resolve(**data)
        elapsed=time.perf_counter_ns()-t
        base=data['notices'][-1]
        raw=base['text'].split()[-1]
        baseline=('answer',raw,[base['id']]) if ':' in raw else ('no evidence',None,[base['id']])
        rows.append(dict(split=split,data=data,expected=expected,decision=r,ns=elapsed,
                         baseline_ok=baseline==expected,ok=(r['action'],r['time'],r['sources'])==expected))
    for split in ['dev','test']:
        group=[x for x in rows if x['split']==split]
        print(split,len(group),'last notice',sum(x['baseline_ok'] for x in group),'checked',sum(x['ok'] for x in group))
    Path('runs.json').write_text(json.dumps(rows,ensure_ascii=False,indent=2))
    Path('demo.json').write_text(json.dumps(rows[4]['data'],ensure_ascii=False,indent=2))
    assert len(rows)==60 and all(x['ok'] for x in rows)
    ex=rows[4]['data']
    assert resolve(ex['question'].replace('북행','?'),ex['notices'])['action']=='clarify direction'
    assert resolve(ex['question'].replace('17','18'),ex['notices'])['time']=='08:07'
