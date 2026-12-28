/* Stands for the agent in the tests: the look of its screen, an input field, and it works after "~". */
#include <stdio.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>

int main(void) {
    char typed[200] = "", c;
    int working = 0, up = 0, said = 0;
    struct termios t;
    tcgetattr(0, &t);
    cfmakeraw(&t);
    tcsetattr(0, TCSANOW, &t);
    for (;;) {
        printf("\033[H\033[2J❯ прошлый вопрос\r\n\r\n● Ответ, см. https://example.org/a, прокрутка %d\r\n\r\n  ⎿  мелкая подпись\r\n"
               "   12 + добавлено\r\n   13 - удалено\r\n\r\n", up);
        for (int i = 0; i < 40; i++) printf("─");
        if (typed[0]) said = 1;
        printf("\r\n❯\302\240%s\r\n", typed[0] || !said ? typed : "\033[2mПродолжай работу\033[0m");   /* it suggests a message */
        for (int i = 0; i < 40; i++) printf("─");
        printf("\r\n  ⏵⏵ auto mode on (shift+tab to cycle)%s · %s\r\n", working ? " · esc to interrupt" : "", typed[0] ? "1 shell, 2 hooks" : "← 2 agents");
        fflush(stdout);
        if (read(0, &c, 1) != 1) pause();
        size_t n = strlen(typed);
        if (c == 27) {   /* an arrow or the wheel */
            char seq[40] = "";
            for (int i = 0; i < 39 && read(0, &c, 1) == 1; ) { seq[i++] = c; if (i > 1 && c >= '@') break; }
            up += !strncmp(seq, "[<64;", 5) - !strncmp(seq, "[<65;", 5);
        }
        else if (c == '~') working = !working;
        else if (c == 127) { if (n) typed[n - 1] = 0; }
        else if (c == '\r') typed[0] = 0;
        else if (c >= ' ' && n < sizeof typed - 1) { typed[n] = c; typed[n + 1] = 0; }
    }
}
