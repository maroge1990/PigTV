R=$1
for i in 1 2 3 4 5 6 7 8; do (cd $R; git checkout -q .); python3 /tmp/split/access.py $R /tmp/split/spec.json /tmp/split/inits.json >/tmp/split/out.txt; python3 /tmp/split/close.py $R >/tmp/split/c.txt; cat /tmp/split/c.txt | cut -c1-300; grep -q "^added 0" /tmp/split/c.txt && break; done; cut -c1-250 /tmp/split/out.txt
