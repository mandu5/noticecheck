"""Offline structured timetable checker. One departure per service and day."""
from datetime import date,datetime
import re,json,sys

def resolve(question, notices):
    parts=question.split()
    if len(parts)!=4: raise ValueError("Use ROUTE STOP DIRECTION YYYY-MM-DD")
    route,stop,direction,day=parts
    day=date.fromisoformat(day)
    aliases={'북행':'N','남행':'S','north':'N','south':'S','?':'?'}
    direction=aliases[direction]
    candidates=[]
    trace=[]
    if len({r['id'] for r in notices})!=len(notices): raise ValueError("duplicate ID")
    for r in notices:
        if (r['route'],r['stop'])!=(route,stop) or direction not in ('?',r['dir']):
            reason='different service'
        elif date.fromisoformat(r['from'])>day:
            reason='future'
        elif r.get('until') and date.fromisoformat(r['until'])<day:
            reason='expired'
        else:
            candidates.append(r)
            reason='eligible'
        trace.append([r['id'],reason])
    def result(action,rows,t=None):
        return dict(action=action,time=t,sources=[r['id'] for r in rows],trace=trace)
    if direction=='?': return result('clarify direction',candidates)
    if not candidates: return result('no evidence',[])
    latest=max(r['revision'] for r in candidates)
    selected=[r for r in candidates if r['revision']==latest]
    trace.append(['revision',latest])
    times=set()
    for r in selected:
        match=re.fullmatch(r'(?:출발|Departure) ([01]\d|2[0-3]):([0-5]\d)',r['text'])
        if not match: return result('no evidence',selected)
        times.add(match[1]+':'+match[2])
    if len(times)>1: return result('conflict',selected)
    return result('answer',selected,times.pop())

if __name__=='__main__':
    data=json.load(sys.stdin)
    print(json.dumps(resolve(data['question'],data['notices']),ensure_ascii=False,indent=2))
