# Same as ../stations.ic: a dict, one line at a time.
import sys

def main():
    stations = {}
    for line in sys.stdin:
        name, number = line.split(";")
        t = int(number.replace(".", ""))
        s = stations.get(name)
        if s is None:
            stations[name] = [t, t, t, 1]
        else:
            if t < s[0]:
                s[0] = t
            if t > s[2]:
                s[2] = t
            s[1] += t
            s[3] += 1
    for name in sorted(stations):
        print(name, *stations[name])

main()
