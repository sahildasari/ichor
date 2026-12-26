# Same sieve as ../sieve.ic, written with plain loops over a byte string.
use strict; use warnings;
my $LIMIT = 10_000_000;

sub sieve {
    my $composite = "\0" x ($LIMIT + 1);
    my ($count, $sum) = (0, 0);
    for my $i (2 .. $LIMIT) {
        next if vec($composite, $i, 8);
        $count++;
        $sum += $i;
        for (my $j = $i * $i; $j <= $LIMIT; $j += $i) { vec($composite, $j, 8) = 1; }
    }
    return ($count, $sum);
}

my ($count, $sum, $rounds) = (0, 0, 0);
for (1 .. 10) { ($count, $sum) = sieve(); $rounds++; }
print "$count\n$sum\n$rounds\n";
