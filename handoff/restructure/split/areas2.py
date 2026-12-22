import sys; sys.path.insert(0,'/tmp/split')
import tgraph as T, collections, re
# file-level reassignments: no edits, just which target a file belongs to
RE={'Player':'RecordingPlayback RecordingPlayer RecordingPlayerScreen RecordingTouchPlayer RecordingPlayerView RecordingGoLive RecordingThumbnails RecordingResume'.split(),
}
for a,fs in RE.items():
  for n,v in T.nodes.items():
    if v[0] in fs: T.area[n]=a
def show(src):
  out=collections.defaultdict(list)
  for n in T.nodes:
    if T.area[n] in src:
      for r in T.refs[n]:
        if T.area[r] not in('Shared','API','Core','UI'): out[(T.area[n],n,T.nodes[n][0])].append(T.area[r]+'.'+r)
  for k,v in sorted(out.items()): print(*k,'->',*v)
if __name__=='__main__': show({'API','Core','UI','Shared'}); print(); show({'App'})
