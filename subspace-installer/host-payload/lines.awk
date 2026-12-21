# Line grammar for the validated, NUL-mapped input from lines.sh.
NR == 1 && /^\357\273\277/ { exit 1 }
{ sub(/\r$/, ""); if (/[[:cntrl:]]|\302[\200-\237]/) exit 1 }
length && !/^#/ { print }
