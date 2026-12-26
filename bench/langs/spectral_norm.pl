# Same arithmetic as ../spectral_norm.ic.
use strict; use warnings; use POSIX 'floor';

sub a_ { my ($i, $j) = @_; return 1.0 / (($i + $j) * ($i + $j + 1) / 2 + $i + 1); }
sub mul_av {
    my ($u, $out) = @_; my $n = $#$u;
    for my $i (0 .. $n) { my $s = 0; $s += a_($i, $_) * $u->[$_] for 0 .. $n; $out->[$i] = $s; }
}
sub mul_atv {
    my ($u, $out) = @_; my $n = $#$u;
    for my $i (0 .. $n) { my $s = 0; $s += a_($_, $i) * $u->[$_] for 0 .. $n; $out->[$i] = $s; }
}
my $n = 2000;
my @u = (1.0) x $n; my @v = (0.0) x $n; my @tmp = (0.0) x $n;
for (1 .. 10) { mul_av(\@u, \@tmp); mul_atv(\@tmp, \@v); mul_av(\@v, \@tmp); mul_atv(\@tmp, \@u); }
my ($vbv, $vv) = (0, 0);
for (0 .. $n - 1) { $vbv += $u[$_] * $v[$_]; $vv += $v[$_] * $v[$_]; }
printf "%d\n", floor(sqrt($vbv / $vv) * 1e9);
