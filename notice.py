"""Offline structured timetable checker. One departure per service and day.

A service is a route, a stop, a direction and, optionally, a trip ("first" or "last" departure of the day).
A notice whose direction is "*" serves a stop that runs in one direction only, so any direction matches it.
Optional aliases map the Korean and English names a notice uses to one route or stop ID. A traveler often names the
direction by its end station ("오이도 방면", "toward Oido"); aliases["toward"][route] maps those names to N or S, and the
query's "toward" sets the direction only when the direction itself is "?". An end station with no alias leaves it "?".
When it asks for the direction, it also returns by_direction: the decision each direction in the notices would get.
"""
from datetime import date
import re,json,sys

DIRECTIONS={'북행':'N','남행':'S','north':'N','south':'S','?':'?'}

def norm(text):
    return re.sub(r"[\s()\[\]{}.,·\-/&'’\"]",'',str(text)).lower()

def canonical(value, table):
    key=norm(value)
    for cid,names in (table or {}).items():
        if key==norm(cid) or any(key==norm(n) for n in names): return cid
    return value

def resolve_query(query, notices, aliases=None):
    aliases=aliases or {}
    route=canonical(query['route'],aliases.get('routes'))
    stop=canonical(query['stop'],aliases.get('stops'))
    direction=DIRECTIONS[query['direction']]
    if direction=='?' and query.get('toward'):
        named=canonical(query['toward'],(aliases.get('toward') or {}).get(route))
        if named in ('N','S'): direction=named
    day=date.fromisoformat(query['date'])
    trip=query.get('trip') or None
    candidates=[]
    trace=[]
    if len({r['id'] for r in notices})!=len(notices): raise ValueError("duplicate ID")
    for r in notices:
        same=norm(r['route'])==norm(route) and norm(r['stop'])==norm(stop) and (r.get('trip') or None)==trip
        if not same or (r['dir']!='*' and direction not in ('?',r['dir'])):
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
    if direction=='?' and any(r['dir']!='*' for r in candidates):
        # What each direction would get, so the reason can say whether times differ by direction (without the times).
        decision=result('clarify direction',candidates)
        named={'N':'north','S':'south'}
        decision['by_direction']={d:{k:v for k,v in resolve_query(dict(query,direction=named[d]),notices,aliases).items() if k!='trace'}
                                  for d in sorted({r['dir'] for r in candidates if r['dir'] in named})}
        return decision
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

def resolve(question, notices):
    parts=question.split()
    if len(parts)!=4: raise ValueError("Use ROUTE STOP DIRECTION YYYY-MM-DD")
    route,stop,direction,day=parts
    return resolve_query(dict(route=route,stop=stop,direction=direction,date=day),notices)

if __name__=='__main__':
    data=json.load(sys.stdin)
    if 'query' in data: decision=resolve_query(data['query'],data['notices'],data.get('aliases'))
    else: decision=resolve(data['question'],data['notices'])
    print(json.dumps(decision,ensure_ascii=False,indent=2))
