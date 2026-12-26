# Same word stream as ../word_count.ic, counted in a hash. Perl turns a product past 64 bits
# into a float, so the generator multiplies 32-bit halves.
use strict; use warnings;
my ($WORDS, $VOCAB) = (3_000_000, 200_000);
my ($mh, $ml) = (6364136223846793005 >> 32, 6364136223846793005 & 0xffffffff);
my ($ah, $al) = (1442695040888963407 >> 32, 1442695040888963407 & 0xffffffff);
my ($h, $l) = (0, 2463534242);
my %counts;
for (1 .. $WORDS) {
    my $lo = $l * $ml;
    my $low = ($lo & 0xffffffff) + $al;
    $h = (($h * $ml & 0xffffffff) + ($l * $mh & 0xffffffff) + ($lo >> 32) + ($low >> 32) + $ah) & 0xffffffff;
    $l = $low & 0xffffffff;
    my $x = ($h >> 1) % $VOCAB;
    my $k = int($x * $x / $VOCAB);
    my $word = '';
    do { $word .= chr(97 + $k % 26); $k = int($k / 26); } while $k;
    $counts{$word}++;
}
my ($largest, $squares) = (0, 0);
for (values %counts) { $largest = $_ if $_ > $largest; $squares += $_ * $_; }
print scalar(keys %counts), "\n$largest\n$squares\n";
