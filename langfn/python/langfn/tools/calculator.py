from __future__ import annotations

import ast
import operator
from typing import Any, Callable, Dict

from pydantic import BaseModel, Field

from ..core.errors import ToolPolicyViolationError
from .base import Tool, ToolContext

_MAX_EXPRESSION_LENGTH = 1024
_MAX_INTEGER_BITS = 4096
_MAX_EXPONENT = 4096

_BINARY_OPS: Dict[type, Callable[[Any, Any], Any]] = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}
_UNARY_OPS: Dict[type, Callable[[Any], Any]] = {ast.UAdd: operator.pos, ast.USub: operator.neg}


class CalculatorArgs(BaseModel):
    expression: str = Field(..., description="The mathematical expression to evaluate")


def calculator(expression: str) -> str:
    if len(expression) > _MAX_EXPRESSION_LENGTH:
        raise ToolPolicyViolationError("Calculator expression is too long")
    try:
        tree = ast.parse(expression, mode="eval")
    except SyntaxError as exc:  # pragma: no cover - parser already exercised via validation path
        raise ToolPolicyViolationError("Invalid calculator expression", metadata={"expression": expression}) from exc
    return str(_evaluate(tree.body))


def _evaluate(node: ast.AST) -> Any:
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        value = node.value
    elif isinstance(node, ast.BinOp) and type(node.op) in _BINARY_OPS:
        left, right = _evaluate(node.left), _evaluate(node.right)
        if isinstance(node.op, ast.Pow):
            if abs(right) > _MAX_EXPONENT:
                raise ToolPolicyViolationError("Calculator exponent is too large")
            if isinstance(left, int) and isinstance(right, int) and right > 0 and abs(left) > 1:
                if left.bit_length() * right > _MAX_INTEGER_BITS:
                    raise ToolPolicyViolationError("Calculator power could exceed the integer size limit")
        value = _BINARY_OPS[type(node.op)](left, right)
    elif isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY_OPS:
        return _UNARY_OPS[type(node.op)](_evaluate(node.operand))
    else:
        raise ToolPolicyViolationError("Calculator expression uses a disallowed grammar")
    if isinstance(value, int) and value.bit_length() > _MAX_INTEGER_BITS:
        raise ToolPolicyViolationError("Calculator integer is too large")
    return value


async def calculate(args: CalculatorArgs, _context: ToolContext) -> str:
    return calculator(args.expression)


def CalculatorTool() -> Tool[CalculatorArgs, str]:
    return Tool(
        name="calculator",
        description="Perform basic mathematical calculations.",
        args_schema=CalculatorArgs,
        execute=calculate,
    )
