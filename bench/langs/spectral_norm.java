// Same arithmetic as ../spectral_norm.ic.
class spectral_norm {
    static double a(int i, int j) { return 1.0 / ((i + j) * (i + j + 1) / 2 + i + 1); }
    static void mulAv(double[] u, double[] out) {
        for (int i = 0; i < u.length; i++) {
            double sum = 0;
            for (int j = 0; j < u.length; j++) sum += a(i, j) * u[j];
            out[i] = sum;
        }
    }
    static void mulAtv(double[] u, double[] out) {
        for (int i = 0; i < u.length; i++) {
            double sum = 0;
            for (int j = 0; j < u.length; j++) sum += a(j, i) * u[j];
            out[i] = sum;
        }
    }
    public static void main(String[] args) {
        int n = 2000;
        double[] u = new double[n], v = new double[n], tmp = new double[n];
        java.util.Arrays.fill(u, 1.0);
        for (int r = 0; r < 10; r++) {
            mulAv(u, tmp); mulAtv(tmp, v);
            mulAv(v, tmp); mulAtv(tmp, u);
        }
        double vbv = 0, vv = 0;
        for (int i = 0; i < n; i++) { vbv += u[i] * v[i]; vv += v[i] * v[i]; }
        System.out.println((long) Math.floor(Math.sqrt(vbv / vv) * 1e9));
    }
}
