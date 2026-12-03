// Order processor. Expected: for each order, sum = qty * unitPrice, total is sum of orders.
// Something is wrong with the totals.
var orders = new[]
{
    new Order(1, 3, 10.0, "widget"),
    new Order(2, 5, 20.0, "gadget"),
    new Order(3, 1, 100.0, "doohickey"),
};

var total = CalculateTotal(orders);
Console.WriteLine($"Total: {total:C}");
Console.WriteLine("Expected: $230.00");

foreach (var o in orders)
{
    var line = CalculateLine(o);
    Console.WriteLine($"Order {o.Id}: {o.Qty} x {o.UnitPrice:C} = {line:C}");
}

static double CalculateLine(Order o)
{
    // BUG: divides instead of multiplies
    return o.Qty / o.UnitPrice;
}

static double CalculateTotal(IEnumerable<Order> orders)
{
    var total = 0.0;
    foreach (var o in orders)
        total += CalculateLine(o);
    return total;
}

record Order(int Id, int Qty, double UnitPrice, string Name);
