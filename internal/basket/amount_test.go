package basket

import "testing"

func TestAmount(t *testing.T) {
	t.Parallel()

	cases := []struct {
		input string
		want  string
		minor int64
	}{
		{"189,90", "189,90", 18990},
		{"1.299,90", "1.299,90", 129990},
		{"1.299", "1.299,00", 129900},
		{"1,299", "1.299,00", 129900},
		{"1,299.90", "1.299,90", 129990},
		{"12.345.678,9", "12.345.678,90", 1234567890},
		{"100,000,000.00", "100.000.000,00", 10000000000},
		{"\u0085 0,05\uFEFF", "0,05", 5},
		{"1299.90", "1.299,90", 129990},
		{"1299", "1.299,00", 129900},
		{"0", "0,00", 0},
		{"-1", "", 0},
		{"1.0.00", "", 0},
		{"1,9999", "", 0},
		{"1.299.90", "", 0},
		{"1,00.00", "", 0},
		{"0,125", "", 0},
		{"1 299", "", 0},
		{"100.000.000,01", "", 0},
		{"", "", 0},
	}

	for _, tc := range cases {
		t.Run(tc.input, func(t *testing.T) {
			t.Parallel()

			got, err := parseAmount(tc.input)
			if tc.want == "" {
				if err == nil {
					t.Fatalf("parsed invalid amount as %d", got)
				}

				return
			}

			if err != nil || got != tc.minor || formatAmount(got) != tc.want {
				t.Fatalf("amount = %d, %q, %v", got, formatAmount(got), err)
			}
		})
	}
}
