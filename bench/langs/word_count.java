// Same word stream as ../word_count.ic, counted in java.util.HashMap.
import java.util.HashMap;
class word_count {
    static final class Counter { long n; }
    public static void main(String[] args) {
        final int WORDS = 3_000_000;
        final long VOCAB = 200_000;
        HashMap<String, Counter> counts = new HashMap<>();
        long state = 2463534242L;
        StringBuilder word = new StringBuilder();
        for (int i = 0; i < WORDS; i++) {
            state = state * 6364136223846793005L + 1442695040888963407L;
            long x = (state >>> 33) % VOCAB, k = x * x / VOCAB;
            word.setLength(0);
            do { word.append((char) (97 + k % 26)); k /= 26; } while (k != 0);
            counts.computeIfAbsent(word.toString(), w -> new Counter()).n++;
        }
        long largest = 0, squares = 0;
        for (Counter c : counts.values()) { largest = Math.max(largest, c.n); squares += c.n * c.n; }
        System.out.println(counts.size());
        System.out.println(largest);
        System.out.println(squares);
    }
}
