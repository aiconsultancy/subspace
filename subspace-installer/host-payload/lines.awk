# The shared byte-oriented line grammar, after iconv has checked UTF-8.
NR == 1 && /^\357\273\277/ { exit 1 }
{ sub(/\r$/, ""); if (/[[:cntrl:]]|\302[\200-\237]/) exit 1 }
length && !/^#/ { print }
