"""stored properties that nonisolated code reads from another area. Inside one module Swift allows that by itself (SE-0434); across modules it must be written. noniso.py <root>"""
import sys
FIX={'PigBase/Models.swift':['package var version: String? = nil\n    package let build: String?']}
for f,olds in FIX.items():
    p=sys.argv[1]+'/PigKit/Sources/'+f; s=open(p).read()
    for o in olds:
        assert s.count(o)==1,(f,o,s.count(o)); s=s.replace(o,o.replace('package ','nonisolated package '))
    open(p,'w').write(s)
