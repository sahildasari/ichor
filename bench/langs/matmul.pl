# Same product as ../matmul.ic: arrays of arrays, i-k-j order.
use strict; use warnings;

my $n = 600;
my @a = map { my $i = $_; [map { $i + $_ } 0 .. $n - 1] } 0 .. $n - 1;
my @b = map { my $i = $_; [map { $i * $_ % 7 } 0 .. $n - 1] } 0 .. $n - 1;
my @c = map { [(0.0) x $n] } 0 .. $n - 1;
for (1 .. 3) {
    for my $i (0 .. $n - 1) {
        my $ci = $c[$i];
        for my $k (0 .. $n - 1) {
            my ($f, $bk) = ($a[$i][$k], $b[$k]);
            $ci->[$_] += $f * $bk->[$_] for 0 .. $n - 1;
        }
    }
}
my $trace = 0;
$trace += $c[$_][$_] for 0 .. $n - 1;
printf "%d\n", $trace;
