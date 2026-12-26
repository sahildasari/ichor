# Same operations as ../int_map.ic on a hash.
use strict; use warnings;

my $s = 42;
my %m;
for (1 .. 3_000_000) {
    { use integer; $s = $s * 6364136223846793005 + 1442695040888963407; } # wraps around
    $m{(($s >> 33) & 0x7FFFFFFF) % 500_000}++;
}
my $hits = 0;
for (1 .. 3_000_000) {
    { use integer; $s = $s * 6364136223846793005 + 1442695040888963407; }
    $hits += $m{(($s >> 33) & 0x7FFFFFFF) % 1_000_000} // 0;
}
my $mix = 0;
for (1 .. 10) {
    while (my ($k, $v) = each %m) { $mix += $k * $v; }
}
my $gone = 0;
for (1 .. 1_000_000) {
    { use integer; $s = $s * 6364136223846793005 + 1442695040888963407; }
    $gone++ if defined delete $m{(($s >> 33) & 0x7FFFFFFF) % 500_000};
}
print "$hits\n$mix\n$gone\n", scalar(keys %m), "\n";
