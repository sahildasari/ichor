// Same sieve as ../sieve.ic, one byte per number.
class sieve {
    static final int LIMIT = 10_000_000;
    static long count, sum;
    static void round() {
        boolean[] composite = new boolean[LIMIT + 1];
        long c = 0, s = 0;
        for (int i = 2; i <= LIMIT; i++) {
            if (!composite[i]) {
                c++;
                s += i;
                for (long j = (long) i * i; j <= LIMIT; j += i) composite[(int) j] = true;
            }
        }
        count = c;
        sum = s;
    }
    public static void main(String[] args) {
        int rounds = 0;
        for (int r = 0; r < 10; r++) { round(); rounds++; }
        System.out.println(count);
        System.out.println(sum);
        System.out.println(rounds);
    }
}
