# Same text and the same passes as ../text.ic.
use strict; use warnings;

my ($text, $s) = ("", 7);
for my $i (0 .. 399_999) {
    { use integer; $s = $s * 6364136223846793005 + 1442695040888963407; } # wraps around
    $text .= $i . ",item" . (($s >> 50) & 0x3FFF) . "," . (($s >> 40) & 0xFFFFFF) . "\n";
}
my ($sum, $longest, $sevens) = (0, 0, 0);
for (1 .. 5) {
    for my $line (split /\n/, $text) {
        my @fields = split /,/, $line;
        $sum += $fields[2];
        $longest = length $fields[1] if length $fields[1] > $longest;
    }
    $sevens += ($text =~ tr/7//);
}
print length($text), "\n$sum\n$longest\n$sevens\n";
