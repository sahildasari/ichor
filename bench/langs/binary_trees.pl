# Same trees as ../binary_trees.ic. A node is a two-element array reference.
use strict; use warnings;

sub build { my $d = shift; return $d == 0 ? [undef, undef] : [build($d - 1), build($d - 1)]; }
sub count { my ($l, $r) = @{$_[0]}; return defined $l ? 1 + count($l) + count($r) : 1; }

my ($lo, $hi) = (4, 16);
print $hi + 1, " ", count(build($hi + 1)), "\n";
my $long_lived = build($hi);
for (my $depth = $lo; $depth <= $hi; $depth += 2) {
    my $iterations = 1 << ($hi - $depth + $lo);
    my $total = 0;
    $total += count(build($depth)) for 1 .. $iterations;
    print "$iterations $depth $total\n";
}
print "$hi ", count($long_lived), "\n";
