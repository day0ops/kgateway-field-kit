import inquirer from 'inquirer';

/** Interactive CLI prompts that fall back to defaults when stdin isn't a TTY (non-interactive runs). */
export class Prompts {
  /**
   * Prompts the user to pick one of a list of choices.
   * @param {Array<{name: string, value: *}>} choices
   * @returns {Promise<*>} the selected value, or the default/first choice when non-interactive
   */
  static async select(message, choices, defaultValue = null) {
    if (!process.stdin.isTTY) {
      const match = choices.find(c => c.value === defaultValue);
      return match ? match.value : (choices[0]?.value ?? null);
    }
    const { value } = await inquirer.prompt([
      { type: 'select', name: 'value', message, choices, default: defaultValue ?? undefined },
    ]);
    return value;
  }

  /**
   * Prompts the user to pick any number of choices via checkboxes.
   * @param {Array<{name: string, value: *}|InstanceType<typeof inquirer.Separator>>} choices
   * @param {Array<*>} [defaultValues=[]] - preselected values; returned as-is when non-interactive
   * @returns {Promise<Array<*>>} the selected values
   */
  static async multiSelect(message, choices, defaultValues = []) {
    if (!process.stdin.isTTY) return defaultValues;
    const { values } = await inquirer.prompt([
      {
        type: 'checkbox',
        name: 'values',
        message,
        choices: choices.map(choice =>
          choice instanceof inquirer.Separator
            ? choice
            : { ...choice, checked: defaultValues.includes(choice.value) },
        ),
      },
    ]);
    return values;
  }

  /** Prompts the user for a yes/no confirmation; returns `defaultValue` when non-interactive. */
  static async confirm(message, defaultValue = false) {
    if (!process.stdin.isTTY) return defaultValue;
    const { confirmed } = await inquirer.prompt([
      { type: 'confirm', name: 'confirmed', message, default: defaultValue },
    ]);
    return confirmed;
  }

  /** Prompts the user for free-text input; returns `defaultValue` when non-interactive. */
  static async input(message, defaultValue = '', validate = null) {
    if (!process.stdin.isTTY) return defaultValue;
    const { value } = await inquirer.prompt([
      {
        type: 'input',
        name: 'value',
        message,
        default: defaultValue,
        validate: validate || (() => true),
      },
    ]);
    return value;
  }
}
