# Same data and the same stable sorts (a merge sort) as ../sorting.ic.
use strict; use warnings;

my $s = 42;
sub rng {
    { use integer; $s = $s * 6364136223846793005 + 1442695040888963407; } # wraps around
    return ($s >> 33) & 0x7FFFFFFF;
}

my @nums = map { rng() } 1 .. 1_000_000;
my @by_key = @nums;
@nums = sort { $a <=> $b } @nums;
@by_key = sort { $b % 1_000_003 <=> $a % 1_000_003 } @by_key;
my @recs = map { [rng() % 1000, "rec $_"] } 0 .. 299_999;
@recs = sort { $a->[0] <=> $b->[0] } @recs;
my @words = map { "w" . rng() } 1 .. 300_000;
@words = sort @words;
print "$nums[1000] $nums[999_999]\n";
print $by_key[0] % 1_000_003, " ", $by_key[999_999] % 1_000_003, "\n";
print "$recs[0][1] $recs[299_999][1]\n";
print "$words[0] $words[299_999]\n";
