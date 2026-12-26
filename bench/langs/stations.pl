# Same as ../stations.ic: a hash, one line at a time.
use strict; use warnings;

my %stations;
while (my $line = <STDIN>) {
    chomp $line;
    my ($name, $t) = split /;/, $line;
    $t =~ tr/.//d;
    my $s = $stations{$name} //= [$t + 0, 0, $t + 0, 0];
    $s->[0] = $t + 0 if $t < $s->[0];
    $s->[2] = $t + 0 if $t > $s->[2];
    $s->[1] += $t;
    $s->[3]++;
}
print "$_ @{$stations{$_}}\n" for sort keys %stations;
