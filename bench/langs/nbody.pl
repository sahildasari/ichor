# Same arithmetic in the same order as ../nbody.ic. One array per field, the fast layout in Perl.
use strict; use warnings; use POSIX 'floor';
my $PI = 3.141592653589793; my $SOLAR = 4.0 * $PI * $PI; my $DAYS = 365.24;
my (@x, @y, @z, @vx, @vy, @vz, @m);
sub body {
    my ($x, $y, $z, $vx, $vy, $vz, $m) = @_;
    push @x, $x; push @y, $y; push @z, $z;
    push @vx, $vx * $DAYS; push @vy, $vy * $DAYS; push @vz, $vz * $DAYS; push @m, $m * $SOLAR;
}
body(0, 0, 0, 0, 0, 0, 1);
body(4.84143144246472090e+00, -1.16032004402742839e+00, -1.03622044471123109e-01, 1.66007664274403694e-03, 7.69901118419740425e-03, -6.90460016972063023e-05, 9.54791938424326609e-04);
body(8.34336671824457987e+00, 4.12479856412430479e+00, -4.03523417114321381e-01, -2.76742510726862411e-03, 4.99852801234917238e-03, 2.30417297573763929e-05, 2.85885980666130812e-04);
body(1.28943695621391310e+01, -1.51111514016986312e+01, -2.23307578892655734e-01, 2.96460137564761618e-03, 2.37847173959480950e-03, -2.96589568540237556e-05, 4.36624404335156298e-05);
body(1.53796971148509165e+01, -2.59193146099879641e+01, 1.79258772950371181e-01, 2.68067772490389322e-03, 1.62824170038242295e-03, -9.51592254519715870e-05, 5.15138902046611451e-05);

sub energy {
    my $e = 0;
    for my $i (0 .. 4) {
        $e += 0.5 * $m[$i] * ($vx[$i] ** 2 + $vy[$i] ** 2 + $vz[$i] ** 2);
        for my $j ($i + 1 .. 4) {
            my ($dx, $dy, $dz) = ($x[$i] - $x[$j], $y[$i] - $y[$j], $z[$i] - $z[$j]);
            $e -= $m[$i] * $m[$j] / sqrt($dx * $dx + $dy * $dy + $dz * $dz);
        }
    }
    return $e;
}
sub advance {
    my $dt = shift;
    for my $i (0 .. 4) {
        for my $j ($i + 1 .. 4) {
            my $dx = $x[$i] - $x[$j]; my $dy = $y[$i] - $y[$j]; my $dz = $z[$i] - $z[$j];
            my $d2 = $dx * $dx + $dy * $dy + $dz * $dz;
            my $mag = $dt / ($d2 * sqrt($d2));
            my ($mi, $mj) = ($m[$i], $m[$j]);
            $vx[$i] -= $dx * $mj * $mag; $vy[$i] -= $dy * $mj * $mag; $vz[$i] -= $dz * $mj * $mag;
            $vx[$j] += $dx * $mi * $mag; $vy[$j] += $dy * $mi * $mag; $vz[$j] += $dz * $mi * $mag;
        }
    }
    for my $i (0 .. 4) { $x[$i] += $dt * $vx[$i]; $y[$i] += $dt * $vy[$i]; $z[$i] += $dt * $vz[$i]; }
}
my ($px, $py, $pz) = (0, 0, 0);
for (0 .. 4) { $px += $vx[$_] * $m[$_]; $py += $vy[$_] * $m[$_]; $pz += $vz[$_] * $m[$_]; }
($vx[0], $vy[0], $vz[0]) = (-$px / $SOLAR, -$py / $SOLAR, -$pz / $SOLAR);
printf "%d\n", floor(energy() * 1e9);
advance(0.01) for 1 .. 5_000_000;
printf "%d\n", floor(energy() * 1e9);
