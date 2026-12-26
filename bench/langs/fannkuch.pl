# Same loops as ../fannkuch.ic.
use strict; use warnings;

sub fannkuch {
    my $n = shift;
    my @perm1 = (0 .. $n - 1); my @perm = (0) x $n; my @count = (0) x $n;
    my ($checksum, $max_flips, $perm_count, $r) = (0, 0, 0, $n);
    while (1) {
        while ($r != 1) { $count[$r - 1] = $r; $r--; }
        $perm[$_] = $perm1[$_] for 0 .. $n - 1;
        my $flips = 0;
        while (my $k = $perm[0]) {
            my ($i, $j) = (0, $k);
            while ($i < $j) { @perm[$i, $j] = @perm[$j, $i]; $i++; $j--; }
            $flips++;
        }
        $max_flips = $flips if $flips > $max_flips;
        $checksum += $perm_count % 2 == 0 ? $flips : -$flips;
        while (1) {
            return ($checksum, $max_flips) if $r == $n;
            my $head = $perm1[0];
            $perm1[$_] = $perm1[$_ + 1] for 0 .. $r - 1;
            $perm1[$r] = $head;
            last if --$count[$r] > 0;
            $r++;
        }
        $perm_count++;
    }
}
print "$_\n" for fannkuch(10);
