import sys,glob,re,os,signal; sys.path.insert(0,'/tmp/split'); import access as A
def h(*a): raise TimeoutError
signal.signal(signal.SIGALRM,h)
for f in sorted(glob.glob('/tmp/swift/PigKit/Sources/PigKit/*.swift')):
  src=open(f,'rb').read(); t=re.sub(rb'(?m)^[ \t]*#(if|elseif|else|endif)\b[^\n]*',lambda m:b' '*len(m[0]),src)
  signal.setitimer(signal.ITIMER_REAL,3)
  try: A.bodies(t)
  except Exception as e: print(os.path.basename(f),len(src),repr(e)[:60])
  signal.setitimer(signal.ITIMER_REAL,0)
